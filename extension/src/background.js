// Telltale — background service worker (MV3). Signature normalization, schema
// inference + confidence, drift detection, persistence, badge/notifications,
// and the per-tab side-panel state machine. All state round-trips to IndexedDB
// because MV3 workers are ephemeral.
import * as db from "./lib/db.js";
import { signatureFor, shapeKey } from "./lib/signature.js";
import { observe, CONF, fieldFirstSeen } from "./lib/inference.js";
import { detectDrift, detectNewFields } from "./lib/drift.js";
import { exportAs, exportBulk } from "./lib/export.js";
import { diffEnvironments } from "./lib/envdiff.js";
import { inferEnv } from "./lib/signature.js";
import { redactShape, redactPII } from "./lib/shape.js";
import * as tier2 from "./lib/tier2.js";

const panelOpen = new Map(); // tabId -> bool (manual open-state machine, F7)

// Register CDP event listeners at module top so Network events can wake the
// ephemeral worker. handleObs is the single inference entrypoint for both tiers.
tier2.setupTier2({ onObservation: handleObs });
loadThresholds(); // re-apply tuned thresholds on every worker spin-up

chrome.runtime.onInstalled.addListener(async () => {
  // No global panel: side_panel has no default_path and the action opens a
  // popup, so the panel never auto-shows. We open it per tab on demand.
  try { await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }); } catch {}
  await db.ensurePersisted();
  await loadThresholds();
  await syncTier2();
});
chrome.runtime.onStartup.addListener(async () => { await loadThresholds(); await syncTier2(); });

// Confidence thresholds are tunable (6.3). Stored globally and applied by
// mutating the shared CONF object the inference/drift modules read at call time.
async function loadThresholds() {
  const { ttPresence, ttMinObs } = await chrome.storage.local.get(["ttPresence", "ttMinObs"]);
  if (typeof ttPresence === "number") CONF.presence = ttPresence;
  if (typeof ttMinObs === "number") CONF.minObs = ttMinObs;
}

const hostOf = (origin) => { try { return new URL(origin).host; } catch { return origin; } };

async function getPolicy(origin) {
  const rec = await db.get("origins", origin);
  if (!rec) return { enabled: false, redaction: "shapes", tier2: false, denied: false };
  // A denied (denylisted) origin never captures, even if previously enabled.
  return { enabled: !!rec.enabled && !rec.denied, redaction: rec.redaction || "shapes",
    tier2: !!rec.tier2, denied: !!rec.denied };
}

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
    if (policy.redaction === "shapes") redactShape(obs.shape);
    else if (piiOn) redactPII(obs.shape, null);            // values mode + PII redaction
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
}

async function processGroup(origin, host, sig, items) {
  let rec = await db.get("signatures", sig.id);
  if (!rec) {
    rec = { id: sig.id, origin, label: sig.label, kind: sig.kind, method: sig.method,
      path: sig.path, statusClass: sig.statusClass, schema: null,
      firstSeen: items[0].ts, lastSeen: items[0].ts, sampleSkip: 0 };
  }
  const suppressed = await loadSuppressions(sig.id);
  const dedup = new Map();   // type|path -> event (collapse repeats within a batch)
  // Per-endpoint threshold override (6.3), falling back to the global CONF.
  const conf = rec.thresholds ? { ...CONF, ...rec.thresholds } : CONF;

  for (const obs of items) {
    // Drift is checked on EVERY observation (cheap, in-memory) regardless of
    // saturation — this is the reservoir guarantee.
    if (rec.schema && rec.schema.observations >= 1) {
      for (const e of [...detectDrift(rec.schema, obs.shape, conf), ...detectNewFields(rec.schema, obs.shape)]) {
        if (suppressed.has(`${e.type}|${e.path}`)) continue;
        const k = `${e.type}|${e.path}`;
        if (!dedup.has(k)) dedup.set(k, e);
      }
    }
    // Merge: always while learning; SAMPLED once saturated to cap write cost.
    const saturated = rec.schema && rec.schema.observations >= SATURATE_OBS;
    if (!saturated) {
      rec.schema = observe(rec.schema, obs.shape, obs.ts);
    } else {
      rec.sampleSkip = (rec.sampleSkip || 0) + 1;
      if (rec.sampleSkip % SAMPLE_RATE === 0) rec.schema = observe(rec.schema, obs.shape, obs.ts);
    }
    rec.lastSeen = obs.ts;
  }

  // Status-code drift once per group (representative obs).
  const statusEvent = await trackStatus(items[items.length - 1], host, sig);
  if (statusEvent && !suppressed.has(`${statusEvent.type}|${statusEvent.path}`)) {
    dedup.set(`${statusEvent.type}|${statusEvent.path}`, statusEvent);
  }

  await db.put("signatures", rec);
  const events = [...dedup.values()];
  if (events.length) await recordDrifts(origin, sig, events, items[items.length - 1].ts);
}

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
  for (const e of events) {
    await db.put("drifts", { origin, signatureId: sig.id, label: sig.label,
      ...e, ts, acknowledged: false });
  }
  // Notification severity floor (off | medium | high). Default: high only.
  const { notifyFloor = "high" } = await chrome.storage.local.get("notifyFloor");
  if (notifyFloor !== "off") {
    const order = { low: 0, medium: 1, high: 2 };
    const floor = order[notifyFloor] ?? 2;
    const top = events.filter((e) => (order[e.severity] ?? 0) >= floor)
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
  // unlimitedStorage exempts the extension's IndexedDB from eviction, which is
  // more reliable than navigator.storage.persist() for an extension origin.
  let persisted = await navigator.storage?.persisted?.().catch(() => false);
  if (!persisted) { try { persisted = await chrome.permissions.contains({ permissions: ["unlimitedStorage"] }); } catch {} }
  return {
    origin, policy,
    tier2Attached: tier2.isAttached(tabId),
    endpoints: sigs.map(summarizeSig).sort((a, b) => b.lastSeen - a.lastSeen),
    drifts,
    stats: {
      endpoints: sigs.length,
      samples: sigs.reduce((n, s) => n + (s.schema?.observations || 0), 0),
      uncaptured: (await db.get("meta", `uc|${origin}`))?.count || 0,
      persisted, quota,
    },
  };
}

function summarizeSig(rec) {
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
    path: rec.path, observations: obs, lastSeen: rec.lastSeen,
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
          await syncTier2();
          return sendResponse({ ok: true });
        }
        case "tt:setTier2": {
          // Permission ("debugger") is requested UI-side from a user gesture.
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
          return sendResponse({ ok: true });
        }
        case "tt:setBlocked": {
          // Denylist: a blocked origin never captures, even if enabled.
          const rec = (await db.get("origins", msg.origin)) || { origin: msg.origin, redaction: "shapes" };
          rec.denied = !!msg.blocked;
          await db.put("origins", rec);
          notifyContent(msg.origin, await getPolicy(msg.origin));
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
          if (!rec || !rec.schema) return sendResponse({ code: "// not learned yet" });
          return sendResponse({ code: exportAs(msg.format, rec.schema, rec) });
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
          return sendResponse({ origins: origins.map((o) =>
            ({ ...o, endpoints: byOrigin[o.origin] || 0, env: o.env || inferEnv(o.origin) })) });
        }
        case "tt:forget":
          await db.forgetOrigin(msg.origin);
          await db.del("meta", `uc|${msg.origin}`);
          notifyContent(msg.origin, { enabled: false, redaction: "shapes" });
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
