// Service worker: keeps the toolbar badge in sync and saves finished recordings,
// so exports land in Downloads even when the popup is closed.
const safeName = (s) =>
  (s || 'Recording')
    .replace(/ - YouTube$/, '')
    .replace(/[\\/:*?"<>|~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, '') || 'Recording';

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== 'bg') return;
  if (msg.type === 'live') {
    chrome.action.setBadgeBackgroundColor({ color: '#7c5cff' });
    chrome.action.setBadgeText({ text: 'ON' });
  } else if (msg.type === 'ended') {
    chrome.action.setBadgeText({ text: '' });
  } else if (msg.type === 'download') {
    for (const f of msg.files) {
      chrome.downloads
        .download({ url: f.url, filename: `LazyMusician/${safeName(msg.name)} - ${f.label}.wav` })
        .catch((e) => console.error('LazyMusician download failed', e));
    }
    chrome.action.setBadgeBackgroundColor({ color: '#22c55e' });
    chrome.action.setBadgeText({ text: '✓' });
    setTimeout(() => chrome.action.setBadgeText({ text: msg.live ? 'ON' : '' }), 4000);
  }
});
