// AudioWorklet: computes a multi-band onset-strength envelope used for BPM + beat-phase tracking.
// Runs on the audio thread, so frame timestamps share the same clock as metronome scheduling.
class OnsetProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.hop = 512;
    this.n = 0;
    this.eLow = 0; this.eMid = 0; this.eHigh = 0; this.eAll = 0;
    this.lpLow = 0; this.lpHigh = 0;
    this.aLow = 1 - Math.exp((-2 * Math.PI * 150) / sampleRate);
    this.aHigh = 1 - Math.exp((-2 * Math.PI * 4000) / sampleRate);
    this.prev = [0, 0, 0];
    this.vals = [];
    this.t0 = 0;
    this.energy = 0;
  }

  process(inputs) {
    const ch = inputs[0];
    if (!ch || ch.length === 0) return true;
    const L = ch[0];
    const R = ch[1] || ch[0];
    const hop = this.hop;
    for (let i = 0; i < L.length; i++) {
      const x = 0.5 * (L[i] + R[i]);
      this.lpLow += this.aLow * (x - this.lpLow);
      this.lpHigh += this.aHigh * (x - this.lpHigh);
      const low = this.lpLow;
      const high = x - this.lpHigh;
      const mid = this.lpHigh - this.lpLow;
      this.eLow += low * low;
      this.eMid += mid * mid;
      this.eHigh += high * high;
      this.eAll += x * x;
      if (++this.n === hop) {
        // log-compressed band energies, half-wave rectified first difference
        const c = [
          Math.log1p(1000 * this.eLow / hop),
          Math.log1p(1000 * this.eMid / hop),
          Math.log1p(1000 * this.eHigh / hop),
        ];
        const o =
          1.5 * Math.max(0, c[0] - this.prev[0]) +
          1.0 * Math.max(0, c[1] - this.prev[1]) +
          0.7 * Math.max(0, c[2] - this.prev[2]);
        this.prev = c;
        if (this.vals.length === 0) {
          this.t0 = currentTime + (i + 1 - hop / 2) / sampleRate;
          this.energy = 0;
        }
        this.vals.push(o);
        this.energy += this.eAll / hop;
        this.eLow = this.eMid = this.eHigh = this.eAll = 0;
        this.n = 0;
        if (this.vals.length >= 24) {
          this.port.postMessage({
            t: this.t0,
            dt: hop / sampleRate,
            v: this.vals,
            energy: this.energy / this.vals.length,
          });
          this.vals = [];
        }
      }
    }
    return true;
  }
}

registerProcessor('onset', OnsetProcessor);

// Real-time pitch shifter (transpose without changing speed).
// Two read heads sweep through a delay line at a rate set by the pitch ratio and are
// crossfaded with sin² windows (which always sum to 1). Low latency (~30 ms), small CPU cost.
// When ratio == 1 it fades back to the untouched dry signal.
class PitchProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'ratio', defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    this.size = 16384;
    this.mask = this.size - 1;
    this.buf = [new Float32Array(this.size), new Float32Array(this.size)];
    this.w = 0;
    this.phase = 0;
    this.win = Math.round(sampleRate * 0.06);
    this.mix = 0;
  }

  read(b, pos) {
    const i0 = Math.floor(pos);
    const f = pos - i0;
    const a = b[i0 & this.mask];
    const c = b[(i0 + 1) & this.mask];
    return a + (c - a) * f;
  }

  process(inputs, outputs, params) {
    const inp = inputs[0];
    const out = outputs[0];
    const ratio = params.ratio[0];
    const target = Math.abs(ratio - 1) < 1e-4 ? 0 : 1;
    const W = this.win;
    const step = (1 - ratio) / W;
    const n = out[0].length;
    const nIn = inp ? inp.length : 0;
    for (let i = 0; i < n; i++) {
      this.mix += (target - this.mix) * 0.002;
      const p1 = this.phase;
      const p2 = p1 + 0.5 >= 1 ? p1 - 0.5 : p1 + 0.5;
      const s1 = Math.sin(Math.PI * p1), s2 = Math.sin(Math.PI * p2);
      const g1 = s1 * s1, g2 = s2 * s2;
      const r1 = this.w - 1 - p1 * W;
      const r2 = this.w - 1 - p2 * W;
      for (let c = 0; c < out.length && c < 2; c++) {
        const src = nIn ? inp[Math.min(c, nIn - 1)] : null;
        const x = src ? src[i] : 0;
        const b = this.buf[c];
        b[this.w] = x;
        const y = this.mix > 1e-4 ? g1 * this.read(b, r1) + g2 * this.read(b, r2) : 0;
        out[c][i] = x * (1 - this.mix) + y * this.mix;
      }
      this.phase += step;
      this.phase -= Math.floor(this.phase);
      this.w = (this.w + 1) & this.mask;
    }
    return true;
  }
}

registerProcessor('pitch', PitchProcessor);

// Recorder: converts its stereo input to 16-bit interleaved PCM and posts it in chunks.
// Start/stop are given as AudioContext times so every track of a take is sample-aligned.
class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.state = 'idle';
    this.startAt = 0;
    this.stopAt = Infinity;
    this.block = new Int16Array(16384);
    this.pos = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.cmd === 'start') { this.state = 'armed'; this.startAt = m.at; this.stopAt = Infinity; }
      else if (m.cmd === 'stop') { this.stopAt = m.at; if (this.state === 'armed') this.finish(); }
    };
  }

  flush() {
    if (!this.pos) return;
    const out = this.block.slice(0, this.pos);
    this.port.postMessage(out, [out.buffer]);
    this.pos = 0;
  }

  finish() {
    this.flush();
    this.port.postMessage({ done: true });
    this.state = 'idle';
  }

  process(inputs) {
    if (this.state === 'idle') return true;
    const ch = inputs[0];
    const L = ch && ch[0];
    const R = ch && (ch[1] || ch[0]);
    const len = L ? L.length : 128;
    for (let i = 0; i < len; i++) {
      const t = currentTime + i / sampleRate;
      if (this.state === 'armed') {
        if (t < this.startAt) continue;
        this.state = 'rec';
      }
      if (t >= this.stopAt) { this.finish(); return true; }
      let l = L ? L[i] : 0, r = R ? R[i] : 0;
      l = l > 1 ? 1 : l < -1 ? -1 : l;
      r = r > 1 ? 1 : r < -1 ? -1 : r;
      this.block[this.pos++] = l < 0 ? l * 0x8000 : l * 0x7fff;
      this.block[this.pos++] = r < 0 ? r * 0x8000 : r * 0x7fff;
      if (this.pos >= this.block.length) this.flush();
    }
    return true;
  }
}

registerProcessor('recorder', RecorderProcessor);

// ---------------------------------------------------------------------------
// Stem separator: one stereo input → 4 stereo outputs (vocals, drums, bass, other).
// The DSP lives in separator.js (loaded into this scope first), shared with the Node tests.
class SeparatorProcessor extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    const o = (opts && opts.processorOptions) || {};
    this.sep = new globalThis.StemSeparator(sampleRate, o.strength ?? 0.6);
    this.port.onmessage = (e) => { if (e.data && typeof e.data.strength === 'number') this.sep.setStrength(e.data.strength); };
    this.zero = new Float32Array(128);
  }
  process(inputs, outputs) {
    const inp = inputs[0];
    const L = inp && inp[0] ? inp[0] : this.zero;
    const R = inp && inp[1] ? inp[1] : L;
    this.sep.process(L, R, outputs);
    return true;
  }
}
registerProcessor('separator', SeparatorProcessor);
