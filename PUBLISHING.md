# Publishing LazyMusician

One zip works in every Chromium browser. You only need to publish in **two stores** to reach almost everyone:

| Browser | Where people install it | What you do |
|---|---|---|
| **Google Chrome** | Chrome Web Store | Publish there (step 2) |
| **Brave, Vivaldi, Arc, Yandex** | Chrome Web Store (they use it directly) | Nothing extra |
| **Microsoft Edge** | Edge Add-ons (Edge can also install from the Chrome Web Store) | Publish there too (step 3), so Edge users find it in their own store |
| **Opera, Opera GX** | Opera add-ons | Optional (step 4) |
| Firefox, Safari | — | Not supported: they don't have the tab-capture feature LazyMusician needs |

Opera has no side panel for extensions. There, clicking the icon opens LazyMusician in its own small window instead.

---

## 1. Build the zip

Every time, before you upload:

1. Raise `"version"` in `manifest.json` (e.g. `0.8.0` → `0.8.1`). Every store refuses a version it has already seen.
2. Build the zip:

```powershell
powershell -ExecutionPolicy Bypass -File store\package.ps1
```

This creates `dist/LazyMusician-<version>.zip` with only the extension files. Upload that same file to each store.

Everything you need to fill in is in [`store/LISTING.md`](store/LISTING.md), and the pictures are in [`store/`](store).

---

## 2. Chrome Web Store (Chrome, Brave, Vivaldi, Arc)

**Cost:** US$5, one time. **Review:** usually a few days; it can take longer because LazyMusician captures tab audio.

1. Go to the developer dashboard: https://chrome.google.com/webstore/devconsole
2. Sign in with the Google account you want to publish under, turn on 2-step verification if asked, accept the developer agreement and pay the US$5 fee.
3. Fill in your publisher name and contact email, and verify the email. Choose **non-trader** if you don't sell anything (EU rule).
4. Click **New item** and upload `dist/LazyMusician-<version>.zip`.
5. **Store listing** tab:
   - Description, category (*Tools*) and language: copy from `store/LISTING.md`.
   - Store icon: `icons/icon128.png`
   - Screenshots (1280×800): `store/screenshot-1-dashboard.png` … `screenshot-4-export.png`
   - Small promo tile (440×280): `store/promo-small-440x280.png`
   - Marquee (1400×560, optional): `store/promo-marquee-1400x560.png`
   - Homepage: `https://github.com/ikmallahmad/LazyMusician`
   - Support: `https://github.com/ikmallahmad/LazyMusician/issues`
6. **Privacy practices** tab:
   - Single purpose and one reason for each permission: copy from `store/LISTING.md`.
   - Remote code: **No**.
   - Data usage: tick **nothing** (LazyMusician collects no data), then tick the three certifications.
   - Privacy policy URL: `https://github.com/ikmallahmad/LazyMusician/blob/main/PRIVACY.md`
7. **Distribution** tab: Public, all regions, free.
8. Click **Submit for review**. You get an email when it's approved, and it goes live.

---

## 3. Microsoft Edge Add-ons (Edge)

**Cost:** free. **Review:** up to about 7 business days.

1. Go to Partner Center: https://partner.microsoft.com/dashboard/microsoftedge
2. Sign in with a Microsoft account and register as an Edge developer (free; choose *Individual*).
3. Click **Create new extension** and upload the same zip.
4. **Availability:** Public, all markets.
5. **Properties:** category *Productivity*, privacy policy URL (same as above), website and support URLs (same as above).
6. **Store listings → English:** description from `store/LISTING.md`, the 128 px icon and the 1280×800 screenshots. The small promo tile (440×280) and the large one (1400×560) are optional.
7. **Notes for certification:** paste the reviewer notes below.
8. Click **Publish**.

---

## 4. Opera add-ons (optional)

**Cost:** free. **Review:** done by volunteers, so it can take a few weeks.

1. Go to https://addons.opera.com/developer/ and sign in or create an Opera account.
2. Click **Upload new extension** and upload the same zip.
3. Fill in the description, category (*Music*), screenshots and privacy policy URL as above, and paste the reviewer notes below.
4. Submit.

Opera users can also install it from the Chrome Web Store with Opera's own *Install Chrome Extensions* add-on, so this step is optional.

---

## Notes for reviewers (paste into each store)

> LazyMusician is a practice tool for musicians. To test it:
> 1. Open any page that plays music, e.g. a YouTube music video, and press play.
> 2. Click the LazyMusician toolbar icon. A side panel opens (a small window in browsers without a side panel) and starts listening to that tab.
> 3. The Dashboard shows the key, BPM and tuner. On the Stems page, press **Vocals only** or **Karaoke** to hear the effect.
> 4. Export → Instant: drop any MP3 or WAV file to get the master and stems as WAV files.
>
> tabCapture is used only after the user clicks the toolbar icon on a tab, and only for that tab. All audio processing happens locally; no data is collected or sent anywhere. The extension does not download media from websites.

---

## 5. Also: a GitHub release (optional)

So people can install it before the store review finishes, or without a store:

1. On GitHub, open the repository → **Releases** → **Draft a new release**.
2. Tag: `v<version>` (e.g. `v0.8.0`), title: `LazyMusician <version>`.
3. Attach `dist/LazyMusician-<version>.zip` and publish.

People then unzip it and load it with **Load unpacked** on `chrome://extensions` (Developer mode on), as described in the README.

---

## Updating later

1. Change the code and raise `"version"` in `manifest.json`.
2. Rebuild the zip with `store\package.ps1`.
3. Upload it in each store: Chrome **Package → Upload new package**; Edge **Extension overview → Update**; Opera **Upload new version**. Then submit for review again.

Installed copies update by themselves once the new version is approved.
