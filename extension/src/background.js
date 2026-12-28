// Telltale — background service worker (MV3) entry point. Wiring only; the work
// lives in ./worker. MV3 workers are ephemeral, so every listener is registered
// synchronously at the top level and all state round-trips to IndexedDB.
import * as db from "./lib/db.js";
import * as tier2 from "./lib/tier2.js";
import * as backup from "./lib/backup.js";
import { loadThresholds, syncInjection, capturePolicy } from "./worker/policy.js";
import { handleObs } from "./worker/pipeline.js";
import { notifyEviction } from "./worker/drift-log.js";
import { registerTabListeners, syncTier2 } from "./worker/tabs.js";
import { registerRouter } from "./worker/router.js";

tier2.setupTier2({ onObservation: handleObs, policyFor: capturePolicy });
registerRouter();
registerTabListeners();
loadThresholds(); // re-apply tuned thresholds on every worker spin-up

async function start() {
  await loadThresholds();
  await syncInjection();
  await syncTier2();
  const ev = await backup.evictionCheck(Date.now());
  if (ev.lost) notifyEviction(ev);
}

chrome.runtime.onInstalled.addListener(async () => {
  // No global panel: the action opens a popup, and the panel is opened per tab
  // on demand.
  await chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  await db.ensurePersisted();
  await start();
});
chrome.runtime.onStartup.addListener(start);

// A host permission can be revoked (or granted) from chrome://extensions
// without going through our UI, so registrations follow the permission state
// rather than assuming our own record is authoritative.
chrome.permissions?.onAdded?.addListener(() => { syncInjection(); });
chrome.permissions?.onRemoved?.addListener(() => { syncInjection(); });
