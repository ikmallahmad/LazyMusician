// Service worker: opens the side panel from the toolbar icon and keeps the toolbar badge in sync
// (ON while capturing, ✓ when a recording's files are ready to download in the app).

// Clicking the icon opens the side panel. The click also lets Chrome capture that tab's audio,
// so we tell the panel which tab it was (it starts capturing if music is playing).
// Browsers without Chrome's side panel (e.g. Opera) get the app in a small window instead.
let appWindowId = null;
async function openAppWindow(tab) {
  if (appWindowId != null) {
    try {
      await chrome.windows.update(appWindowId, { focused: true });
      return false;
    } catch { appWindowId = null; }
  }
  const w = await chrome.windows.create({ url: `app.html?win=1&tab=${tab.id}`, type: 'popup', width: 440, height: 760 });
  appWindowId = w.id;
  return true;
}
chrome.windows.onRemoved.addListener((id) => { if (id === appWindowId) appWindowId = null; });

chrome.action.onClicked.addListener(async (tab) => {
  let opened = false;
  try {
    if (!chrome.sidePanel || !chrome.sidePanel.open) throw new Error('no side panel');
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch {
    opened = await openAppWindow(tab).catch(() => false);
  }
  // A freshly opened window starts on this tab by itself; an open panel/window is told about it.
  if (!opened) setTimeout(() => chrome.runtime.sendMessage({ target: 'panel', type: 'invoked', tabId: tab.id }).catch(() => {}), 400);
});
chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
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
