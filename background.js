// Service worker: opens the side panel from the toolbar icon and keeps the toolbar badge in sync
// (ON while capturing, ✓ when a recording's files are ready to download in the app).

// Clicking the icon opens the side panel. The click also lets Chrome capture that tab's audio,
// so we tell the panel which tab it was (it starts capturing if music is playing).
chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  setTimeout(() => chrome.runtime.sendMessage({ target: 'panel', type: 'invoked', tabId: tab.id }).catch(() => {}), 400);
});
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
});
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== 'bg') return;
  if (msg.type === 'live') {
    chrome.action.setBadgeBackgroundColor({ color: '#ff3c00' });
    chrome.action.setBadgeText({ text: 'ON' });
  } else if (msg.type === 'ended') {
    chrome.action.setBadgeText({ text: '' });
  } else if (msg.type === 'ready') {
    // a recording finished: its files are waiting in the app (nothing is downloaded automatically)
    chrome.action.setBadgeBackgroundColor({ color: '#1f8a4c' });
    chrome.action.setBadgeText({ text: '✓' });
    setTimeout(() => chrome.action.setBadgeText({ text: msg.live ? 'ON' : '' }), 4000);
  }
});
