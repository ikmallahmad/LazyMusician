// Tiny service worker: only keeps the toolbar badge in sync with the audio engine.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== 'bg') return;
  if (msg.type === 'live') {
    chrome.action.setBadgeBackgroundColor({ color: '#7c5cff' });
    chrome.action.setBadgeText({ text: 'ON' });
  } else if (msg.type === 'ended') {
    chrome.action.setBadgeText({ text: '' });
  }
});
