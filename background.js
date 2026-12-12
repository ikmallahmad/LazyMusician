// Service worker: opens the side panel from the toolbar icon, keeps the badge in sync and saves
// finished recordings, so exports land in Downloads even when the panel is closed.

// Clicking the icon opens the side panel. The click also lets Chrome capture that tab's audio,
// so we tell the panel which tab it was (it starts capturing if music is playing).
chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  setTimeout(() => chrome.runtime.sendMessage({ target: 'panel', type: 'invoked', tabId: tab.id }).catch(() => {}), 400);
});
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
});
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
    chrome.action.setBadgeBackgroundColor({ color: '#ff3c00' });
    chrome.action.setBadgeText({ text: 'ON' });
  } else if (msg.type === 'ended') {
    chrome.action.setBadgeText({ text: '' });
  } else if (msg.type === 'download') {
    for (const f of msg.files) {
      chrome.downloads
        .download({ url: f.url, filename: `LazyMusician/${safeName(msg.name)} - ${f.label}.wav` })
        .catch((e) => console.error('LazyMusician download failed', e));
    }
    chrome.action.setBadgeBackgroundColor({ color: '#1f8a4c' });
    chrome.action.setBadgeText({ text: '✓' });
    setTimeout(() => chrome.action.setBadgeText({ text: msg.live ? 'ON' : '' }), 4000);
  }
});
