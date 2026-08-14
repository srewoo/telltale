// Telltale — background service worker (MV3). Signature normalization, schema
// inference + confidence, drift detection, persistence, badge/notifications,
// and the per-tab side-panel state machine. All state round-trips to IndexedDB
// because MV3 workers are ephemeral.
import * as db from "./lib/db.js";
import { signatureFor, shapeKey, setDiscriminators, getDiscriminators } from "./lib/signature.js";
import { observe, CONF, fieldFirstSeen } from "./lib/inference.js";
import { detectDrift, detectNewFields } from "./lib/drift.js";
import { exportAs, exportBulk } from "./lib/export.js";
import { diffEnvironments } from "./lib/envdiff.js";
import { inferEnv } from "./lib/signature.js";
import { redactShape, redactPII } from "./lib/shape.js";
import * as tier2 from "./lib/tier2.js";
import { makeBaseline, driftVsBaseline, baselineDivergences, SOURCE } from "./lib/baseline.js";
import { parseSpec, diffSpecAgainstTraffic, specKey } from "./lib/spec.js";
import * as backup from "./lib/backup.js";
import * as inject from "./lib/inject.js";

const panelOpen = new Map(); // tabId -> bool (manual open-state machine, F7)

// Register CDP event listeners at module top so Network events can wake the
// ephemeral worker. handleObs is the single inference entrypoint for both tiers.
// redactionFor lets Tier-2 strip values before they ever reach the queue.
tier2.setupTier2({ onObservation: handleObs, redactionFor: redactionModeFor });
loadThresholds(); // re-apply tuned thresholds on every worker spin-up

async function redactionModeFor(origin) {
  return (await getPolicy(origin)).redaction || "shapes";
}

chrome.runtime.onInstalled.addListener(async () => {
  // No global panel: side_panel has no default_path and the action opens a
  // popup, so the panel never auto-shows. We open it per tab on demand.
  try { await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }); } catch {}
  await db.ensurePersisted();
  await loadThresholds();
  await syncInjection();
  await syncTier2();
  await backup.evictionCheck(Date.now());
});
chrome.runtime.onStartup.addListener(async () => {
  await loadThresholds();
  await syncInjection();
  await syncTier2();
  // Cheapest possible moment to notice the store was wiped, and the only one
  // that happens without user interaction.
  const ev = await backup.evictionCheck(Date.now());
  if (ev.lost) notifyEviction(ev);
});

// Confidence thresholds are tunable (6.3). Stored globally and applied by
// mutating the shared CONF object the inference/drift modules read at call time.
// Query-param discriminators (6.1) load the same way.
async function loadThresholds() {
  const { ttPresence, ttMinObs, ttDiscriminators } =
    await chrome.storage.local.get(["ttPresence", "ttMinObs", "ttDiscriminators"]);
  if (typeof ttPresence === "number") CONF.presence = ttPresence;
  if (typeof ttMinObs === "number") CONF.minObs = ttMinObs;
  if (Array.isArray(ttDiscriminators)) setDiscriminators(ttDiscriminators);
}

// A host permission can be revoked (or granted) from chrome://extensions
// without going through our UI, so registrations follow the permission state
// rather than assuming our own record is authoritative.
chrome.permissions?.onAdded?.addListener(() => { syncInjection(); });
chrome.permissions?.onRemoved?.addListener(() => { syncInjection(); });

function notifyEviction(ev) {
  chrome.notifications?.create?.({
    type: "basic", iconUrl: "icons/icon128.png",
    title: "Telltale — learned contracts were lost",
    message: ev.hasBackup
      ? `Browser storage was cleared (${ev.was} endpoints). A backup from ${new Date(ev.backupAt).toLocaleDateString()} can be restored from Options.`
      : `Browser storage was cleared (${ev.was} endpoints). No backup was available.`,
    priority: 2,
  }, () => void chrome.runtime.lastError);
}

const hostOf = (origin) => { try { return new URL(origin).host; } catch { return origin; } };

async function getPolicy(origin) {
  const rec = await db.get("origins", origin);
  if (!rec) return { enabled: false, redaction: "shapes", tier2: false, denied: false };
  // A denied (denylisted) origin never captures, even if previously enabled.
  return { enabled: !!rec.enabled && !rec.denied, redaction: rec.redaction || "shapes",
    tier2: !!rec.tier2, denied: !!rec.denied };
}

// Origins that should have capture scripts registered right now.
async function enabledOrigins() {
  const all = await db.all("origins");
  return all.filter((o) => o.enabled && !o.denied).map((o) => o.origin);
}

// Keep registered content scripts in step with the enabled set. Cheap and
// idempotent, so it runs after every policy or permission change.
async function syncInjection() {
  try { return await inject.reconcile(await enabledOrigins()); }
  catch { return null; }
}

// Deep Capture (Tier-2) only exists in the separate "Telltale Deep" build, which
// is the only one that carries the `debugger` permission. The standard build
// hides the control rather than offering something it cannot do.
const deepCaptureAvailable = () => !!chrome.debugger;

// ---------------- observation pipeline (off-hot-path, batched) ----------------
// Observations are queued and drained in batches so inference + IndexedDB writes
// never run on the request's hot path. Once a signature saturates, full merges
// are SAMPLED (1-in-N) to cap write cost — but drift detection still runs on
// EVERY observation so rare disappearance / type / enum drift is never missed
// (reservoir principle, §8 + dev-review).
const SATURATE_OBS = 300;   // observations after which a schema is "saturated"
const SAMPLE_RATE = 10;     // when saturated, fully merge 1 in N observations
const DRAIN_MS = 60;        // batching window

let queue = [];
let drainScheduled = false;

async function handleObs(origin, obs) {
  // Keep observations with an inferable shape AND uncaptured markers (F1 counter).
  // Plain non-JSON metadata carries neither and is dropped.
  if (!obs.shape && !obs.uncaptured) return;
  queue.push({ origin, obs });
  if (!drainScheduled) { drainScheduled = true; setTimeout(drainQueue, DRAIN_MS); }
}

async function drainQueue() {
  drainScheduled = false;
  const batch = queue; queue = [];
  if (!batch.length) return;

  const policyCache = new Map();
  const getCachedPolicy = async (o) => {
    if (!policyCache.has(o)) policyCache.set(o, await getPolicy(o));
    return policyCache.get(o);
  };
  // Global "auto-redact PII-shaped fields" toggle (§9 / B6). Applied in values
  // mode; shapes mode already strips every value.
  const { pii: piiOn } = await chrome.storage.local.get("pii");

  // Group by signature so each endpoint's record is read/written once per batch.
  const groups = new Map();
  const touchedOrigins = new Set();
  const uncaptured = new Map();   // origin -> count of requests Tier-1 couldn't read
  for (const { origin, obs } of batch) {
    const policy = await getCachedPolicy(origin);
    if (!policy.enabled) continue;
    if (obs.uncaptured) {                                  // F1: surface, don't drop
      uncaptured.set(origin, (uncaptured.get(origin) || 0) + 1);
      touchedOrigins.add(origin);
      continue;
    }
    if (policy.redaction === "shapes") {
      redactShape(obs.shape);
      if (obs.reqShape) redactShape(obs.reqShape);
    } else if (piiOn) {
      redactPII(obs.shape, null);                          // values mode + PII redaction
      if (obs.reqShape) redactPII(obs.reqShape, null);
    }
    const host = hostOf(origin);
    const sig = signatureFor(obs, host);
    const key = sig.id;
    if (!groups.has(key)) groups.set(key, { origin, host, sig, items: [] });
    groups.get(key).items.push(obs);
  }

  for (const { origin, host, sig, items } of groups.values()) {
    await processGroup(origin, host, sig, items);
    touchedOrigins.add(origin);
  }
  // Persist per-origin uncaptured counts so the panel can surface them (F1).
  for (const [origin, n] of uncaptured) {
    const rec = (await db.get("meta", `uc|${origin}`)) || { key: `uc|${origin}`, count: 0 };
    rec.count += n;
    await db.put("meta", rec);
  }
  // Refresh badge + any open panel once per origin per batch.
  for (const origin of touchedOrigins) {
    await updateBadgeForOrigin(origin, await unseenCounts(origin));
    chrome.runtime.sendMessage({ type: "tt:update", origin }).catch(() => {});
  }
  // Durability housekeeping: both calls are self-throttled, so running them on
  // the drain path costs nothing and needs no `alarms` permission.
  if (touchedOrigins.size) {
    try { await backup.maybeAutoBackup(Date.now()); } catch { /* never block capture */ }
  }
}

async function processGroup(origin, host, sig, items) {
  let rec = await db.get("signatures", sig.id);
  if (!rec) {
    rec = { id: sig.id, origin, label: sig.label, kind: sig.kind, method: sig.method,
      path: sig.path, query: sig.query, ws: sig.ws, statusClass: sig.statusClass, schema: null,
      firstSeen: items[0].ts, lastSeen: items[0].ts, sampleSkip: 0 };
  }
  const suppressed = await loadSuppressions(sig.id);
  const dedup = new Map();   // side|vs|type|path -> event (collapse within a batch)
  // Per-endpoint threshold override (6.3), falling back to the global CONF.
  const conf = rec.thresholds ? { ...CONF, ...rec.thresholds } : CONF;
  // The approved contract, if one is pinned (F14). Unlike rec.schema it never
  // absorbs observations, so a breaking deploy can't quietly become the new
  // normal — drift against it keeps firing until someone fixes or re-pins.
  const baseline = await db.get("baselines", sig.id).catch(() => null);
  const add = (e) => {
    const key = `${e.side || "response"}|${e.vs || "learned"}|${e.type}|${e.path}`;
    if (suppressed.has(`${e.type}|${e.path}`)) return;
    if (!dedup.has(key)) dedup.set(key, e);
  };

  for (const obs of items) {
    // Drift is checked on EVERY observation (cheap, in-memory) regardless of
    // saturation — this is the reservoir guarantee.
    if (rec.schema && rec.schema.observations >= 1) {
      for (const e of [...detectDrift(rec.schema, obs.shape, conf), ...detectNewFields(rec.schema, obs.shape)]) add(e);
    }
    if (baseline) for (const e of driftVsBaseline(baseline, obs.shape, conf)) add(e);

    // Request-side drift (B4): same taxonomy, tagged `side: "request"`. A field
    // vanishing from OUR request is a client-side change, not a server break, so
    // it doesn't deserve the same severity as a response field disappearing.
    if (obs.reqShape) {
      if (rec.reqSchema && rec.reqSchema.observations >= 1) {
        for (const e of [...detectDrift(rec.reqSchema, obs.reqShape, conf), ...detectNewFields(rec.reqSchema, obs.reqShape)]) {
          add({ ...e, side: "request", severity: e.type === "field_disappeared" ? "medium" : e.severity });
        }
      }
      if (baseline?.reqSchema) {
        for (const e of driftVsBaseline({ ...baseline, schema: baseline.reqSchema }, obs.reqShape, conf)) {
          add({ ...e, side: "request" });
        }
      }
    }

    // Merge: always while learning; SAMPLED once saturated to cap write cost.
    const saturated = rec.schema && rec.schema.observations >= SATURATE_OBS;
    if (!saturated) {
      rec.schema = observe(rec.schema, obs.shape, obs.ts);
      if (obs.reqShape) rec.reqSchema = observe(rec.reqSchema, obs.reqShape, obs.ts);
    } else {
      rec.sampleSkip = (rec.sampleSkip || 0) + 1;
      if (rec.sampleSkip % SAMPLE_RATE === 0) {
        rec.schema = observe(rec.schema, obs.shape, obs.ts);
        if (obs.reqShape) rec.reqSchema = observe(rec.reqSchema, obs.reqShape, obs.ts);
      }
    }
    rec.lastSeen = obs.ts;
  }

  // Status-code drift once per group (representative obs).
  const statusEvent = await trackStatus(items[items.length - 1], host, sig);
  if (statusEvent) add(statusEvent);

  await db.put("signatures", rec);
  const events = [...dedup.values()];
  if (events.length) await recordDrifts(origin, sig, events, items[items.length - 1].ts);
}

// Identity of a drift finding: same field, same violation, same contract it
// violated, same direction.
const driftKey = (d) =>
  `${d.side || "response"}|${d.vs || "learned"}|${d.type}|${d.path}|${d.after ?? ""}`;

async function loadSuppressions(signatureId) {
  const all = await db.all("suppressions");
  return new Set(all.filter((s) => s.signatureId === signatureId).map((s) => s.eventKey));
}

async function trackStatus(obs, host, sig) {
  const key = shapeKey(obs, host);
  const meta = (await db.get("meta", key)) || { key, classes: [] };
  const cls = sig.statusClass;
  if (!meta.classes.includes(cls)) {
    const isNew = meta.classes.length > 0;
    const prev = meta.classes.slice();
    meta.classes.push(cls);
    await db.put("meta", meta);
    if (isNew && (cls.startsWith("4") || cls.startsWith("5") || cls === "0xx")) {
      return { type: "status_changed", severity: cls.startsWith("5") ? "high" : "medium",
        path: "$", confidence: 100, seen: 0,
        before: prev.join(","), after: cls };
    }
  }
  return null;
}

async function recordDrifts(origin, sig, events, ts) {
  // Persistent de-duplication. Within a batch `dedup` collapses repeats, but a
  // violation that keeps recurring across batches would insert a new row every
  // time — and a pinned baseline never absorbs the change, so that would be
  // every single response, forever. One open row per distinct violation, with a
  // recurrence count, is the honest representation.
  const open = (await db.allByIndex("drifts", "signatureId", sig.id)).filter((d) => !d.acknowledged);
  const byKey = new Map(open.map((d) => [driftKey(d), d]));
  const fresh = [];
  for (const e of events) {
    const existing = byKey.get(driftKey(e));
    if (existing) {
      existing.count = (existing.count || 1) + 1;
      existing.ts = ts;
      await db.put("drifts", existing);
      continue;
    }
    const row = { origin, signatureId: sig.id, label: sig.label, ...e, ts, count: 1, acknowledged: false };
    await db.put("drifts", row);
    fresh.push(e);
  }
  // Only a genuinely new violation is worth interrupting someone for.
  if (!fresh.length) return;
  // Notification severity floor (off | medium | high). Default: high only.
  const { notifyFloor = "high" } = await chrome.storage.local.get("notifyFloor");
  if (notifyFloor !== "off") {
    const order = { low: 0, medium: 1, high: 2 };
    const floor = order[notifyFloor] ?? 2;
    const top = fresh.filter((e) => (order[e.severity] ?? 0) >= floor)
      .sort((a, b) => (order[b.severity] ?? 0) - (order[a.severity] ?? 0))[0];
    if (top) notifyHigh(sig, top);
  }
  // Badge + panel refresh happen once per origin per batch in drainQueue().
}

async function unseenCounts(origin) {
  const drifts = await db.allByIndex("drifts", "origin", origin);
  const open = drifts.filter((d) => !d.acknowledged);
  return { total: open.length,
    high: open.filter((d) => d.severity === "high").length,
    med: open.filter((d) => d.severity === "medium").length };
}

async function updateBadgeForOrigin(origin, counts) {
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (!t.url || !t.id) continue;
    let h; try { h = new URL(t.url).origin; } catch { continue; }
    if (h !== origin) continue;
    const txt = counts.total ? String(counts.total) : "";
    chrome.action.setBadgeText({ tabId: t.id, text: txt }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId: t.id,
      color: counts.high ? "#B5552E" : "#9A6B1E" }).catch(() => {});
  }
}

// Navigate root.children along a drift path ($.a.b, $.a[].b) and set a manual
// volatile override (6.5). mode: "volatile" | "stable" | null (clear).
function setVolatileAtPath(root, path, mode) {
  const parts = String(path).replace(/^\$\.?/, "").split(".").filter(Boolean);
  let node = root;
  for (let seg of parts) {
    const isArr = seg.endsWith("[]");
    if (isArr) seg = seg.slice(0, -2);
    if (seg) { node = node.children?.[seg]; if (!node) return false; }
    if (isArr) { node = node.element; if (!node) return false; }
  }
  node.volatileOverride = mode || undefined;
  node.volatile = mode === "volatile";
  return true;
}

function notifyHigh(sig, e) {
  chrome.notifications?.create?.({
    type: "basic", iconUrl: "icons/icon128.png",
    title: `Telltale — ${e.type === "field_disappeared" ? "Field disappeared" : "Contract drift"}`,
    message: `${sig.label}\n${e.path}: ${e.before} → ${e.after}`,
    priority: 1,
  }, () => void chrome.runtime.lastError);
}

// ---------------- side panel (tab-scoped, F7) ----------------
// Pre-bind each http(s) tab to its own panel path so the popup's open() (which
// must run inside the user gesture) has the path ready — no race, no global panel.
async function preparePanel(tabId, url) {
  if (!url || !/^https?:/.test(url)) {
    try { await chrome.sidePanel.setOptions({ tabId, enabled: false }); } catch {}
    return;
  }
  try {
    await chrome.sidePanel.setOptions({ tabId,
      path: `ui/sidepanel.html?tabId=${tabId}`, enabled: true });
  } catch {}
}
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (t) preparePanel(tabId, t.url);
});
chrome.tabs.onRemoved.addListener((tabId) => { panelOpen.delete(tabId); tier2.detach(tabId); });

// ---------------- Tier-2 (CDP) attach lifecycle ----------------
// Attach the debugger to tabs whose origin has Tier-2 + capture enabled; detach
// otherwise. Re-run on enable/disable, navigation, and worker startup.
async function syncTier2() {
  if (!chrome.debugger) return;
  let tabs; try { tabs = await chrome.tabs.query({}); } catch { return; }
  for (const t of tabs) {
    if (!t.id || !t.url) continue;
    let origin; try { origin = new URL(t.url).origin; } catch { continue; }
    if (!/^https?:/.test(origin)) { tier2.detach(t.id); continue; }
    const p = await getPolicy(origin);
    if (p.enabled && p.tier2) await tier2.attach(t.id, origin);
    else if (tier2.isAttached(t.id)) await tier2.detach(t.id);
  }
}

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!info.url && info.status !== "loading") return;
  if (!tab.url) return;
  let origin; try { origin = new URL(tab.url).origin; } catch { return; }
  const p = await getPolicy(origin);
  if (p.enabled && p.tier2) await tier2.attach(tabId, origin);
  else if (tier2.isAttached(tabId)) await tier2.detach(tabId);
});

// ---------------- panel data ----------------
async function panelData(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !tab.url) return { origin: null };
  let origin; try { origin = new URL(tab.url).origin; } catch { return { origin: null }; }
  const policy = await getPolicy(origin);
  const sigs = await db.allByIndex("signatures", "origin", origin);
  const drifts = (await db.allByIndex("drifts", "origin", origin))
    .sort((a, b) => b.ts - a.ts).slice(0, 200);
  const quota = await db.quota();
  const baselines = await db.allByIndex("baselines", "origin", origin).catch(() => []);
  const baselineIds = new Set(baselines.map((b) => b.id));
  const spec = await db.get("specs", origin).catch(() => null);
  const health = await backup.storageHealth();
  const eviction = await backup.evictionCheck(Date.now());
  // unlimitedStorage exempts the extension's IndexedDB from eviction, which is
  // more reliable than navigator.storage.persist() for an extension origin.
  let persisted = await navigator.storage?.persisted?.().catch(() => false);
  if (!persisted) { try { persisted = await chrome.permissions.contains({ permissions: ["unlimitedStorage"] }); } catch {} }
  const hostGranted = await inject.hasHostPermission(origin);
  const registered = (await inject.registeredKeys()).has(inject.keyFor(origin));
  return {
    origin, policy,
    // Capture needs BOTH the stored policy and a live host grant. Reporting them
    // separately is what lets the panel say "grant access" instead of showing an
    // enabled toggle that captures nothing.
    capture: { hostGranted, registered, deepCaptureAvailable: deepCaptureAvailable() },
    tier2Attached: tier2.isAttached(tabId),
    endpoints: sigs.map((s) => summarizeSig(s, baselineIds)).sort((a, b) => b.lastSeen - a.lastSeen),
    drifts,
    spec: spec ? { importedAt: spec.importedAt, title: spec.title, endpoints: spec.endpoints?.length || 0 } : null,
    stats: {
      endpoints: sigs.length,
      samples: sigs.reduce((n, s) => n + (s.schema?.observations || 0), 0),
      uncaptured: (await db.get("meta", `uc|${origin}`))?.count || 0,
      baselines: baselines.length,
      persisted, quota, health, eviction,
    },
  };
}

function summarizeSig(rec, baselineIds) {
  const obs = rec.schema?.observations || 0;
  const root = rec.schema?.root;
  let confident = 0, fields = 0;
  if (root && root.children) {
    for (const k of Object.keys(root.children)) {
      fields++;
      const c = root.children[k];
      if (c.seen >= CONF.minObs && c.seen / root.seen >= CONF.presence) confident++;
    }
  }
  const ratio = fields ? confident / fields : (obs >= CONF.minObs ? 1 : obs / CONF.minObs);
  return { id: rec.id, label: rec.label, kind: rec.kind, method: rec.method,
    path: rec.path, query: rec.query, observations: obs, lastSeen: rec.lastSeen,
    hasRequestSchema: !!rec.reqSchema, pinned: !!baselineIds?.has(rec.id),
    confidence: Math.round(Math.min(1, ratio) * 100),
    status: obs < 3 ? "rare" : obs < CONF.minObs ? "building" : "ready" };
}

// ---------------- message router ----------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case "tt:getPolicy":
          return sendResponse({ policy: await getPolicy(msg.origin) });
        case "tt:obs":
          await handleObs(msg.origin, msg.obs); return sendResponse({ ok: true });
        case "tt:openPanel": {
          // Actual open() happens in the popup gesture; here we just ensure the
          // tab-scoped path is bound and record state.
          const t = await chrome.tabs.get(msg.tabId).catch(() => null);
          if (t) await preparePanel(msg.tabId, t.url);
          panelOpen.set(msg.tabId, true);
          return sendResponse({ ok: true });
        }
        case "tt:panelData":
          return sendResponse(await panelData(msg.tabId));
        case "tt:setEnabled": {
          let rec = await db.get("origins", msg.origin);
          if (!rec) {
            // First time enabling this origin: apply the configured redaction default.
            const { redactDefault = "shapes" } = await chrome.storage.local.get("redactDefault");
            rec = { origin: msg.origin, redaction: redactDefault };
          }
          rec.enabled = !!msg.enabled;
          await db.put("origins", rec);
          await db.ensurePersisted();
          notifyContent(msg.origin, await getPolicy(msg.origin));
          // Register/unregister capture for exactly this origin. The host
          // permission itself must have been requested UI-side from the user's
          // gesture; if it wasn't granted we say so instead of silently
          // pretending capture is on.
          await syncInjection();
          await syncTier2();
          const granted = await inject.hasHostPermission(msg.origin);
          return sendResponse({ ok: true, hostGranted: granted,
            needsReload: !!msg.enabled && granted });
        }
        case "tt:setTier2": {
          // Only the "Telltale Deep" build carries the `debugger` permission.
          if (!deepCaptureAvailable()) {
            return sendResponse({ error: "Deep Capture needs the Telltale Deep build (this build has no debugger access)." });
          }
          const rec = (await db.get("origins", msg.origin)) || { origin: msg.origin, enabled: false, redaction: "shapes" };
          rec.tier2 = !!msg.enabled;
          await db.put("origins", rec);
          await syncTier2();
          return sendResponse({ ok: true });
        }
        case "tt:addOrigin": {
          // Allowlist add: enable capture for an origin in advance.
          let origin; try { origin = new URL(msg.origin).origin; } catch { return sendResponse({ error: "bad origin" }); }
          const { redactDefault = "shapes" } = await chrome.storage.local.get("redactDefault");
          const rec = (await db.get("origins", origin)) || { origin, redaction: redactDefault };
          rec.enabled = true; rec.denied = false;
          await db.put("origins", rec);
          notifyContent(origin, await getPolicy(origin));
          await syncInjection();
          return sendResponse({ ok: true, hostGranted: await inject.hasHostPermission(origin) });
        }
        case "tt:setBlocked": {
          // Denylist: a blocked origin never captures, even if enabled.
          const rec = (await db.get("origins", msg.origin)) || { origin: msg.origin, redaction: "shapes" };
          rec.denied = !!msg.blocked;
          await db.put("origins", rec);
          notifyContent(msg.origin, await getPolicy(msg.origin));
          await syncInjection();
          await syncTier2();
          return sendResponse({ ok: true });
        }
        case "tt:setThresholds": {
          if (typeof msg.presence === "number") { CONF.presence = msg.presence; await chrome.storage.local.set({ ttPresence: msg.presence }); }
          if (typeof msg.minObs === "number") { CONF.minObs = msg.minObs; await chrome.storage.local.set({ ttMinObs: msg.minObs }); }
          return sendResponse({ ok: true, presence: CONF.presence, minObs: CONF.minObs });
        }
        case "tt:setVolatile": {
          const rec = await db.get("signatures", msg.signatureId);
          if (!rec || !rec.schema?.root) return sendResponse({ error: "no schema" });
          const okSet = setVolatileAtPath(rec.schema.root, msg.path, msg.mode);
          if (okSet) await db.put("signatures", rec);
          return sendResponse({ ok: okSet });
        }
        case "tt:setRedaction": {
          const rec = (await db.get("origins", msg.origin)) || { origin: msg.origin, enabled: false };
          rec.redaction = msg.redaction;
          await db.put("origins", rec);
          notifyContent(msg.origin, await getPolicy(msg.origin));
          return sendResponse({ ok: true });
        }
        case "tt:markNoise": {
          await db.put("suppressions", { key: `${msg.signatureId}|${msg.eventKey}`,
            signatureId: msg.signatureId, eventKey: msg.eventKey });
          if (msg.driftId != null) {
            const d = await db.get("drifts", msg.driftId);
            if (d) { d.acknowledged = true; await db.put("drifts", d); }
          }
          await updateBadgeForOrigin(msg.origin, await unseenCounts(msg.origin));
          return sendResponse({ ok: true });
        }
        case "tt:unmarkNoise": {
          await db.del("suppressions", `${msg.signatureId}|${msg.eventKey}`);
          return sendResponse({ ok: true });
        }
        case "tt:acknowledge": {
          const drifts = await db.allByIndex("drifts", "origin", msg.origin);
          await Promise.all(drifts.filter((d) => !d.acknowledged)
            .map((d) => { d.acknowledged = true; return db.put("drifts", d); }));
          await updateBadgeForOrigin(msg.origin, { total: 0, high: 0, med: 0 });
          return sendResponse({ ok: true });
        }
        case "tt:export": {
          const rec = await db.get("signatures", msg.signatureId);
          if (!rec) return sendResponse({ code: "// not learned yet" });
          // `which: "request"` exports the inferred REQUEST body type (B4) —
          // just as useful as the response type when writing a client.
          const schema = msg.which === "request" ? rec.reqSchema : rec.schema;
          if (!schema) return sendResponse({ code: msg.which === "request"
            ? "// no JSON request body observed for this endpoint" : "// not learned yet" });
          const label = msg.which === "request" ? { ...rec, label: `${rec.label} Request` } : rec;
          return sendResponse({ code: exportAs(msg.format, schema, label) });
        }
        case "tt:schema": {
          const rec = await db.get("signatures", msg.signatureId);
          return sendResponse({ rec });
        }
        case "tt:exportBulk": {
          // F10 — whole-origin export to one TS module / OpenAPI document.
          const recs = await db.allByIndex("signatures", "origin", msg.origin);
          return sendResponse({ code: exportBulk(msg.format, recs) });
        }
        case "tt:timeline": {
          // F11 — per-endpoint history: field first-seen + drift events, merged.
          const rec = await db.get("signatures", msg.signatureId);
          if (!rec) return sendResponse({ events: [] });
          const fields = fieldFirstSeen(rec.schema).map((f) =>
            ({ ts: f.firstSeen, kind: "field_added", text: `${f.path.replace(/^\$\.?/, "")}: ${f.type}` }));
          const drifts = (await db.allByIndex("drifts", "signatureId", msg.signatureId))
            .map((d) => ({ ts: d.ts, kind: "drift", severity: d.severity, text: `${d.type.replace(/_/g, " ")} · ${String(d.path).replace(/^\$\.?/, "")}` }));
          const events = [{ ts: rec.firstSeen, kind: "learned", text: "endpoint first learned" }, ...fields, ...drifts]
            .filter((e) => e.ts).sort((a, b) => a.ts - b.ts);
          return sendResponse({ events, label: rec.label });
        }
        case "tt:setEnv": {
          // F12 — environment tag for an origin.
          const rec = (await db.get("origins", msg.origin)) || { origin: msg.origin, enabled: false, redaction: "shapes" };
          rec.env = msg.env || undefined;
          await db.put("origins", rec);
          return sendResponse({ ok: true });
        }
        case "tt:envDiff": {
          // F13 — cross-environment contract diff for matching signatures.
          const recsA = await db.allByIndex("signatures", "origin", msg.originA);
          const recsB = await db.allByIndex("signatures", "origin", msg.originB);
          return sendResponse(diffEnvironments(recsA, recsB));
        }
        case "tt:setSigThresholds": {
          // Per-endpoint threshold override (6.3).
          const rec = await db.get("signatures", msg.signatureId);
          if (!rec) return sendResponse({ error: "no sig" });
          if (msg.presence == null && msg.minObs == null) delete rec.thresholds;
          else rec.thresholds = {
            ...(typeof msg.presence === "number" ? { presence: msg.presence } : {}),
            ...(typeof msg.minObs === "number" ? { minObs: msg.minObs } : {}),
          };
          await db.put("signatures", rec);
          return sendResponse({ ok: true });
        }
        case "tt:listOrigins": {
          const origins = await db.all("origins");
          const sigs = await db.all("signatures");
          const byOrigin = {};
          for (const s of sigs) byOrigin[s.origin] = (byOrigin[s.origin] || 0) + 1;
          const keys = await inject.registeredKeys();
          const rows = [];
          for (const o of origins) {
            rows.push({ ...o, endpoints: byOrigin[o.origin] || 0, env: o.env || inferEnv(o.origin),
              hostGranted: await inject.hasHostPermission(o.origin),
              registered: keys.has(inject.keyFor(o.origin)) });
          }
          return sendResponse({ origins: rows, deepCaptureAvailable: deepCaptureAvailable() });
        }
        // ---- F14: pinned baselines ----
        case "tt:pinBaseline": {
          const rec = await db.get("signatures", msg.signatureId);
          if (!rec || !rec.schema) return sendResponse({ error: "nothing learned yet" });
          const b = makeBaseline(rec, SOURCE.pinned, Date.now());
          await db.put("baselines", b);
          return sendResponse({ ok: true, baseline: { source: b.source, ts: b.ts, observations: b.observations } });
        }
        case "tt:unpinBaseline": {
          await db.del("baselines", msg.signatureId);
          return sendResponse({ ok: true });
        }
        case "tt:baselineDiff": {
          // "How far have we drifted since we approved this?" — independent of
          // any single response.
          const rec = await db.get("signatures", msg.signatureId);
          const b = await db.get("baselines", msg.signatureId);
          if (!rec || !b) return sendResponse({ error: "no baseline pinned" });
          return sendResponse({
            label: rec.label, source: b.source, ts: b.ts, observations: b.observations,
            divergences: baselineDivergences(b, rec),
            requestDivergences: b.reqSchema && rec.reqSchema
              ? baselineDivergences({ ...b, schema: b.reqSchema }, { ...rec, schema: rec.reqSchema })
              : [],
          });
        }
        case "tt:listBaselines": {
          const list = await db.allByIndex("baselines", "origin", msg.origin);
          return sendResponse({ baselines: list.map((b) =>
            ({ id: b.id, label: b.label, source: b.source, ts: b.ts, observations: b.observations })) });
        }

        // ---- F15: OpenAPI spec import + conformance ----
        case "tt:importSpec": {
          let parsed;
          try { parsed = parseSpec(msg.text); }
          catch (e) { return sendResponse({ error: e.message }); }
          await db.put("specs", {
            origin: msg.origin, importedAt: Date.now(),
            title: parsed.info?.title || null, version: parsed.info?.version || null,
            endpoints: parsed.endpoints, warnings: parsed.warnings,
          });
          return sendResponse({ ok: true, endpoints: parsed.endpoints.length,
            warnings: parsed.warnings, title: parsed.info?.title || null });
        }
        case "tt:specReport": {
          const spec = await db.get("specs", msg.origin);
          if (!spec) return sendResponse({ error: "no spec imported for this origin" });
          const recs = await db.allByIndex("signatures", "origin", msg.origin);
          const report = diffSpecAgainstTraffic(spec.endpoints, recs);
          return sendResponse({ ...report, importedAt: spec.importedAt, title: spec.title, warnings: spec.warnings });
        }
        case "tt:forgetSpec": {
          await db.del("specs", msg.origin);
          return sendResponse({ ok: true });
        }
        case "tt:pinSpecBaselines": {
          // Adopt the declared contract as the approved baseline for every
          // endpoint the spec describes. This is the strongest version of the
          // feature: from here on, drift means "diverged from the spec", and no
          // amount of observed traffic can move that bar.
          const spec = await db.get("specs", msg.origin);
          if (!spec) return sendResponse({ error: "no spec imported" });
          const recs = await db.allByIndex("signatures", "origin", msg.origin);
          const byKey = new Map(recs.filter((r) => !r.kind || r.kind === "rest")
            .map((r) => [specKey(r.method, r.path, r.statusClass), r]));
          let pinned = 0;
          for (const ep of spec.endpoints) {
            const rec = byKey.get(specKey(ep.method, ep.normalizedPath, ep.statusClass));
            if (!rec) continue;
            await db.put("baselines", makeBaseline(
              { ...rec, schema: ep.schema, reqSchema: ep.reqSchema }, SOURCE.spec, Date.now(),
              { specTitle: spec.title || null, pathTemplate: ep.pathTemplate }));
            pinned++;
          }
          return sendResponse({ ok: true, pinned, declared: spec.endpoints.length });
        }

        // ---- §12: storage durability ----
        case "tt:storageHealth": {
          const health = await backup.storageHealth();
          const eviction = await backup.evictionCheck(Date.now());
          const latest = await backup.readBackup("latest");
          return sendResponse({ ...health, eviction,
            backup: latest ? { ts: latest.ts, endpoints: latest.signatures?.length || 0, slim: !!latest.slim } : null });
        }
        case "tt:makeBackup":
          return sendResponse(await backup.writeBackup(Date.now()));
        case "tt:restoreBackup": {
          const snap = msg.snapshot || await backup.readBackup(msg.which || "latest");
          if (!snap) return sendResponse({ error: "no backup available" });
          try { return sendResponse({ ok: true, ...(await backup.restore(snap, { overwrite: !!msg.overwrite })) }); }
          catch (e) { return sendResponse({ error: e.message }); }
        }
        case "tt:exportSnapshot":
          return sendResponse({ snapshot: await backup.snapshot(Date.now(), !!msg.slim) });
        case "tt:setDiscriminators": {
          // Query params whose VALUES split an endpoint into separate contracts.
          const list = Array.isArray(msg.list) ? msg.list : [];
          setDiscriminators(list);
          await chrome.storage.local.set({ ttDiscriminators: getDiscriminators() });
          return sendResponse({ ok: true, list: getDiscriminators() });
        }
        case "tt:getDiscriminators":
          return sendResponse({ list: getDiscriminators() });

        // ---- least-privilege capture ----
        case "tt:captureState": {
          // Used by every UI surface before it offers to enable an origin.
          const granted = msg.origin ? await inject.hasHostPermission(msg.origin) : false;
          return sendResponse({
            hostGranted: granted,
            registered: msg.origin ? (await inject.registeredKeys()).has(inject.keyFor(msg.origin)) : false,
            deepCaptureAvailable: deepCaptureAvailable(),
            supported: inject.available(),
          });
        }
        case "tt:syncInjection":
          // Called by the UI right after a permission prompt resolves, since the
          // grant happens in the UI's gesture and the worker learns of it here.
          return sendResponse({ ok: true, ...(await syncInjection()) });
        case "tt:revokeHost": {
          await inject.unregisterFor(msg.origin);
          const removed = await inject.removeHostPermission(msg.origin);
          return sendResponse({ ok: true, removed });
        }

        case "tt:forget":
          await db.forgetOrigin(msg.origin);
          await db.del("meta", `uc|${msg.origin}`);
          // Deliberate deletion, not eviction — reset the tripwire so forgetting
          // the last origin doesn't raise a data-loss alarm.
          await backup.noteIntentionalClear(Date.now());
          notifyContent(msg.origin, { enabled: false, redaction: "shapes" });
          // Forgetting an origin means giving back its access, not just deleting
          // the rows. Pausing keeps the grant so resuming needs no new prompt.
          await inject.unregisterFor(msg.origin);
          await inject.removeHostPermission(msg.origin);
          await syncInjection();
          return sendResponse({ ok: true });
        default:
          return sendResponse({ error: "unknown" });
      }
    } catch (err) {
      return sendResponse({ error: String(err && err.message || err) });
    }
  })();
  return true; // async response
});

async function notifyContent(origin, policy) {
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (!t.id || !t.url) continue;
    let h; try { h = new URL(t.url).origin; } catch { continue; }
    if (h === origin) chrome.tabs.sendMessage(t.id, { type: "tt:policy", origin, policy }).catch(() => {});
  }
}
