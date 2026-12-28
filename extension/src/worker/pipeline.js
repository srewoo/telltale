// Telltale — the observation pipeline: queue → redact → group by endpoint →
// detect drift → learn → persist. Batched so inference and IndexedDB writes stay
// off the request's hot path.
import * as db from "../lib/db.js";
import { signatureFor, shapeKey } from "../lib/signature.js";
import { observe, CONF } from "../lib/inference.js";
import { detectDrift, detectNewFields } from "../lib/drift.js";
import { driftVsBaseline } from "../lib/baseline.js";
import { redactShape, redactPII } from "../lib/shape.js";
import { trackLatency, trackErrorRate, trackHeaders, contentTypeEvent } from "../lib/health.js";
import * as backup from "../lib/backup.js";
import { getPolicy, hostOf } from "./policy.js";
import { recordDrifts, pruneDrifts, refreshBadge } from "./drift-log.js";

// Once an endpoint is well known, full merges are SAMPLED to cap write cost.
// Drift detection still runs on EVERY observation, so a rare disappearance is
// never missed.
const SATURATE_OBS = 300;
const SAMPLE_RATE = 10;
const DRAIN_MS = 60;
const MAX_QUEUE = 5000;     // a runaway socket must not exhaust the worker

let queue = [];
let timer = null;
let draining = Promise.resolve();

const isObservation = (o) => !!o && typeof o === "object" && typeof o.method === "string" && typeof o.url === "string";

export async function handleObs(origin, obs) {
  if (!isObservation(obs) || queue.length >= MAX_QUEUE) return;
  queue.push({ origin, obs: { ...obs, ts: typeof obs.ts === "number" ? obs.ts : Date.now() } });
  timer ??= setTimeout(() => {
    timer = null;
    // One batch at a time: two overlapping read-modify-write passes over the
    // same endpoint would lose one of the updates.
    draining = draining.then(drainQueue).catch((e) => console.error("[telltale] batch failed", e));
  }, DRAIN_MS);
}

async function drainQueue() {
  const batch = queue; queue = [];
  if (!batch.length) return;
  // Global "auto-redact PII-shaped fields" toggle (§9 / B6). Applied in values
  // mode; shapes mode already strips every value.
  const { pii } = await chrome.storage.local.get("pii");
  const policies = new Map();
  const groups = new Map();       // endpoint -> its observations, read/written once per batch
  const uncaptured = new Map();   // origin -> count of requests we couldn't read
  const touched = new Set();

  for (const { origin, obs } of batch) {
    if (!policies.has(origin)) policies.set(origin, await getPolicy(origin));
    const policy = policies.get(origin);
    if (!policy.enabled) continue;
    if (obs.uncaptured) {                                  // F1: surface, don't drop
      uncaptured.set(origin, (uncaptured.get(origin) || 0) + 1);
      touched.add(origin);
      continue;
    }
    redactObs(obs, policy, pii);
    const host = hostOf(origin);
    const sig = signatureFor(obs, host);
    if (!groups.has(sig.id)) groups.set(sig.id, { origin, host, sig, items: [] });
    groups.get(sig.id).items.push(obs);
  }

  for (const group of groups.values()) if (await processGroup(group)) touched.add(group.origin);
  for (const [origin, n] of uncaptured) {
    const key = `uc|${origin}`;
    const rec = (await db.get("meta", key)) || { key, count: 0 };
    await db.put("meta", { ...rec, count: rec.count + n });
  }
  for (const origin of touched) {
    await pruneDrifts(origin, Date.now());
    await refreshBadge(origin);
    chrome.runtime.sendMessage({ type: "tt:update", origin })?.catch?.(() => {});   // no panel open
  }
  // Self-throttled, so running it here needs no `alarms` permission.
  if (touched.size) await backup.maybeAutoBackup(Date.now()).catch((e) => console.error("[telltale] backup failed", e));
}

// The capture side redacts first; this is the backstop before anything persists.
function redactObs(obs, policy, pii) {
  for (const s of [obs.shape, obs.reqShape]) {
    if (!s) continue;
    if (policy.redaction !== "values") redactShape(s);
    else if (pii) redactPII(s, null);
  }
}

const newRecord = (origin, sig, ts) => ({
  id: sig.id, origin, label: sig.label, kind: sig.kind, method: sig.method, host: sig.host, op: sig.op,
  path: sig.path, query: sig.query, ws: sig.ws, statusClass: sig.statusClass, schema: null,
  firstSeen: ts, lastSeen: ts, sampleSkip: 0,
});

/** @returns {Promise<boolean>} whether anything about the origin changed */
async function processGroup({ origin, host, sig, items }) {
  let rec = await db.get("signatures", sig.id);
  const collect = collector(await loadSuppressions(sig.id));
  const statusTracked = await trackStatus(items, host, sig, collect.add);

  // Non-JSON traffic (images, HTML, CSVs) never creates an endpoint, but it
  // matters when a known JSON endpoint starts answering with it.
  const shaped = items.filter((o) => o.shape);
  if (!rec && !shaped.length) {
    if (statusTracked) await flush(origin, sig, collect.events(), items);
    return statusTracked;
  }
  rec = rec || newRecord(origin, sig, shaped[0].ts);

  // Per-endpoint threshold override (6.3), falling back to the global CONF.
  const conf = rec.thresholds ? { ...CONF, ...rec.thresholds } : CONF;
  // The approved contract, if one is pinned (F14). Unlike rec.schema it never
  // absorbs observations, so a breaking deploy can't quietly become the new
  // normal — drift against it keeps firing until someone fixes or re-pins.
  const baseline = await db.get("baselines", sig.id);
  for (const obs of items) {
    checkTransport(rec, obs, collect.add);
    if (!obs.shape) continue;
    const surprises = checkContract(rec, baseline, obs, conf, collect.add);
    learn(rec, obs, surprises);
    rec.lastSeen = obs.ts;
  }
  await db.put("signatures", rec);
  await flush(origin, sig, collect.events(), items);
  return true;
}

const flush = async (origin, sig, events, items) => {
  if (events.length) await recordDrifts(origin, sig, events, items.at(-1).ts);
};

// Collapse repeats within a batch, dropping what the user marked as noise.
function collector(suppressed) {
  const found = new Map();
  return {
    add(e) {
      if (!e || suppressed.has(`${e.type}|${e.path}`)) return;
      const key = `${e.side || "response"}|${e.vs || "learned"}|${e.type}|${e.path}`;
      if (!found.has(key)) found.set(key, e);
    },
    events: () => [...found.values()],
  };
}

async function loadSuppressions(signatureId) {
  // Keys are `${signatureId}|…`, so a key range reads only this endpoint's rows.
  const rows = await db.allByPrefix("suppressions", `${signatureId}|`);
  return new Set(rows.map((s) => s.eventKey));
}

function checkTransport(rec, obs, add) {
  add(contentTypeEvent(rec, obs));
  for (const e of trackHeaders(rec, obs.shape ? obs.headers : null)) add(e);
  add(trackLatency(rec, obs.ms));
}

function checkSide(schema, sample, conf) {
  if (!schema?.observations) return [];
  return [...detectDrift(schema, sample, conf), ...detectNewFields(schema, sample, conf)];
}

/** @returns {boolean} whether the learned contract was contradicted */
function checkContract(rec, baseline, obs, conf, add) {
  const learned = checkSide(rec.schema, obs.shape, conf);
  learned.forEach(add);
  if (baseline) driftVsBaseline(baseline, obs.shape, conf).forEach(add);
  if (!obs.reqShape) return learned.length > 0;

  // Request-side drift (B4): same taxonomy, tagged `side: "request"`. A field
  // vanishing from OUR request is a client-side change, not a server break, so
  // it doesn't deserve the same severity as a response field disappearing.
  const sent = checkSide(rec.reqSchema, obs.reqShape, conf);
  for (const e of sent) add({ ...e, side: "request", severity: e.type === "field_disappeared" ? "medium" : e.severity });
  if (baseline?.reqSchema) {
    for (const e of driftVsBaseline({ ...baseline, schema: baseline.reqSchema }, obs.reqShape, conf)) add({ ...e, side: "request" });
  }
  return learned.length + sent.length > 0;
}

function learn(rec, obs, surprises) {
  if ((rec.schema?.observations || 0) >= SATURATE_OBS) {
    rec.sampleSkip = (rec.sampleSkip || 0) + 1;
    // Something new is always worth learning, or it would alert again and again.
    if (!surprises && rec.sampleSkip % SAMPLE_RATE !== 0) return;
  }
  rec.schema = observe(rec.schema, obs.shape, obs.ts);
  if (obs.reqShape) rec.reqSchema = observe(rec.reqSchema, obs.reqShape, obs.ts);
}

// Status classes and failure rate, tracked per request shape rather than per
// endpoint record because each status class is its own record.
async function trackStatus(items, host, sig, add) {
  if (sig.kind === "websocket") return false;
  const key = shapeKey(items[0], host);
  const known = await db.get("meta", key);
  if (!known && !items.some((o) => o.shape)) return false;
  const meta = known || { key, classes: [] };
  for (const o of items) add(trackErrorRate(meta, o.status));
  const cls = sig.statusClass;
  if (!meta.classes.includes(cls)) {
    if (meta.classes.length && /^[045]/.test(cls)) {
      add({ type: "status_changed", severity: cls[0] === "5" ? "high" : "medium", path: "$", confidence: 100, seen: 0,
        before: meta.classes.join(","), after: cls });
    }
    meta.classes = [...meta.classes, cls];
  }
  await db.put("meta", meta);
  return true;
}
