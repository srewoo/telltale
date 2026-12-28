// Telltale — tab-bound concerns: the per-tab side panel, the debugger attach
// lifecycle, and pushing policy changes to open pages.
import * as tier2 from "../lib/tier2.js";
import { preparePanel } from "../lib/panel-host.js";
import { getPolicy, capturePolicy, originOf, deepCaptureAvailable } from "./policy.js";

// Attach the debugger to a tab whose origin has Deep Capture + capture enabled;
// detach otherwise.
async function syncTab(tabId, url) {
  const origin = originOf(url);
  const p = origin && /^https?:/.test(origin) ? await getPolicy(origin) : { enabled: false };
  if (p.enabled && p.tier2) await tier2.attach(tabId, origin);
  else await tier2.detach(tabId);
}

export async function syncTier2() {
  if (!deepCaptureAvailable()) return;
  for (const t of await chrome.tabs.query({})) if (t.id && t.url) await syncTab(t.id, t.url);
}

export async function notifyContent(origin) {
  const policy = await capturePolicy(origin);
  for (const t of await chrome.tabs.query({})) {
    if (t.id && originOf(t.url) === origin) chrome.tabs.sendMessage(t.id, { type: "tt:policy", origin, policy }).catch(() => {});
  }
}

// Pre-bind each http(s) tab to its own panel path so the popup's open() (which
// must run inside the user gesture) has the path ready — no race, no global panel.
export function registerTabListeners() {
  chrome.tabs.onActivated.addListener(async ({ tabId }) => {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (t) await preparePanel(tabId, t.url);
  });
  chrome.tabs.onRemoved.addListener((tabId) => { tier2.detach(tabId); });
  chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
    if ((!info.url && info.status !== "loading") || !tab.url) return;
    await preparePanel(tabId, tab.url);
    if (deepCaptureAvailable()) await syncTab(tabId, tab.url);
  });
}
