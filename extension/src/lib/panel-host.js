// Telltale — where the panel lives. Chromium browsers have a side panel;
// Firefox has a sidebar with a different API. Both are bound per tab.
const PATH = (tabId) => `ui/sidepanel.html?tabId=${tabId}`;
/** @returns {any} Firefox only */
const sidebar = () => /** @type {any} */ (globalThis).browser?.sidebarAction;

export async function preparePanel(tabId, url) {
  const enabled = /^https?:/.test(url || "");
  try {
    if (chrome.sidePanel) {
      await chrome.sidePanel.setOptions(enabled ? { tabId, path: PATH(tabId), enabled: true } : { tabId, enabled: false });
    } else if (enabled) await sidebar()?.setPanel({ tabId, panel: PATH(tabId) });
  } catch { /* the tab closed meanwhile */ }
}

/**
 * Must be called synchronously from a click: both browsers reject the open once
 * the user gesture is lost, and Firefox loses it at the first await.
 */
export function openPanel(tabId) {
  if (!chrome.sidePanel) {
    const bar = sidebar();
    if (!bar) return Promise.reject(new Error("this browser has no side panel"));
    bar.setPanel({ tabId, panel: PATH(tabId) });
    return bar.open();
  }
  chrome.sidePanel.setOptions({ tabId, path: PATH(tabId), enabled: true });
  return chrome.sidePanel.open({ tabId });
}
