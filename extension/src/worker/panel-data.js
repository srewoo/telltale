// Telltale — the read model behind the popup and side panel.
import * as db from "../lib/db.js";
import { CONF, objectCount, isExpected } from "../lib/inference.js";
import { latencyOf } from "../lib/health.js";
import * as backup from "../lib/backup.js";
import * as inject from "../lib/inject.js";
import * as tier2 from "../lib/tier2.js";
import { getPolicy, originOf, deepCaptureAvailable } from "./policy.js";

const MAX_DRIFTS = 200;
const rank = (d) => ["low", "medium", "high"].indexOf(d.severity);

// unlimitedStorage exempts the extension's IndexedDB from eviction, which is
// more reliable than navigator.storage.persist() for an extension origin.
async function isPersisted() {
  if (await navigator.storage?.persisted?.().catch(() => false)) return true;
  return chrome.permissions.contains({ permissions: ["unlimitedStorage"] }).catch(() => false);
}

export async function captureState(origin) {
  return {
    hostGranted: origin ? await inject.hasHostPermission(origin) : false,
    registered: origin ? (await inject.registeredKeys()).has(inject.keyFor(origin)) : false,
    deepCaptureAvailable: deepCaptureAvailable(),
    supported: inject.available(),
  };
}

export async function panelData(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const origin = tab?.url ? originOf(tab.url) : null;
  if (!origin || !/^https?:/.test(origin)) return { origin: null };

  const [policy, sigs, allDrifts, baselines, spec, uncaptured, capture] = await Promise.all([
    getPolicy(origin), db.allByIndex("signatures", "origin", origin), db.allByIndex("drifts", "origin", origin),
    db.allByIndex("baselines", "origin", origin), db.get("specs", origin), db.get("meta", `uc|${origin}`), captureState(origin),
  ]);
  const pinned = new Set(baselines.map((b) => b.id));
  // Open findings first, so a burst of acknowledged rows can't push one out.
  const drifts = allDrifts.sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged) || b.ts - a.ts || rank(b) - rank(a)).slice(0, MAX_DRIFTS);
  return {
    origin, policy, capture, drifts,
    tier2Attached: tier2.isAttached(tabId),
    endpoints: sigs.map((s) => summarize(s, pinned)).sort((a, b) => b.lastSeen - a.lastSeen),
    spec: spec ? { importedAt: spec.importedAt, title: spec.title, endpoints: spec.endpoints?.length || 0 } : null,
    stats: {
      endpoints: sigs.length,
      samples: sigs.reduce((n, s) => n + (s.schema?.observations || 0), 0),
      uncaptured: uncaptured?.count || 0,
      baselines: baselines.length,
      persisted: await isPersisted(),
      quota: await db.quota(),
      health: await backup.storageHealth(),
      eviction: await backup.evictionCheck(Date.now()),
    },
  };
}

function summarize(rec, pinned) {
  const obs = rec.schema?.observations || 0;
  const conf = { ...CONF, ...rec.thresholds };
  const fields = Object.values(rec.schema?.root?.children || {});
  const base = objectCount(rec.schema?.root);
  const confident = fields.filter((c) => isExpected(c, base, conf)).length;
  const ratio = fields.length ? confident / fields.length : Math.min(1, obs / conf.minObs);
  return { id: rec.id, label: rec.label, kind: rec.kind, method: rec.method, host: rec.host,
    path: rec.path, query: rec.query, observations: obs, lastSeen: rec.lastSeen,
    statusClass: rec.statusClass, latency: latencyOf(rec),
    thresholds: { presence: conf.presence, minObs: conf.minObs },
    hasRequestSchema: !!rec.reqSchema, pinned: pinned.has(rec.id),
    confidence: Math.round(ratio * 100),
    status: obs < 3 ? "rare" : obs < conf.minObs ? "building" : "ready" };
}
