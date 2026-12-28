// Telltale — handlers for learned contracts: export, noise, thresholds,
// baselines, spec conformance and environment diffs.
import * as db from "../lib/db.js";
import { CONF, fieldFirstSeen } from "../lib/inference.js";
import { exportAs, exportBulk } from "../lib/export.js";
import { diffEnvironments } from "../lib/envdiff.js";
import { makeBaseline, baselineDivergences, SOURCE } from "../lib/baseline.js";
import { parseSpec, diffSpecAgainstTraffic, indexRecords, recordsFor } from "../lib/spec.js";
import { setDiscriminators, getDiscriminators } from "../lib/signature.js";
import { acknowledgeAll, refreshBadge } from "./drift-log.js";

const recordsOf = (origin) => db.allByIndex("signatures", "origin", origin);
const trimPath = (p) => String(p).replace(/^\$\.?/, "");

// Navigate root.children along a drift path ($.a.b, $.a[].b, $[].b) and set a
// manual volatile override (6.5). mode: "volatile" | "stable" | null (clear).
function setVolatileAtPath(root, path, mode) {
  let node = root;
  for (const part of String(path).replace(/^\$/, "").split(".").filter(Boolean)) {
    const depth = (part.match(/\[\]/g) || []).length;
    const name = part.replace(/(\[\])+$/, "");
    if (name) node = Object.hasOwn(node.children || {}, name) ? node.children[name] : null;
    for (let i = 0; i < depth && node; i++) node = node.element;
    if (!node) return false;
  }
  node.volatileOverride = mode || undefined;
  node.volatile = mode === "volatile";
  node.ephemeral = mode === "volatile";
  return true;
}

async function exportOne(msg) {
  const rec = await db.get("signatures", msg.signatureId);
  if (!rec) return { code: "// not learned yet" };
  // `which: "request"` exports the inferred REQUEST body type (B4) — just as
  // useful as the response type when writing a client.
  const request = msg.which === "request";
  const schema = request ? rec.reqSchema : rec.schema;
  if (!schema) return { code: request ? "// no JSON request body observed for this endpoint" : "// not learned yet" };
  return { code: exportAs(msg.format, schema, request ? { ...rec, label: `${rec.label} Request` } : rec) };
}

// F11 — per-endpoint history: field first-seen + drift events, merged.
async function timeline(msg) {
  const rec = await db.get("signatures", msg.signatureId);
  if (!rec) return { events: [] };
  const fields = fieldFirstSeen(rec.schema)
    .map((f) => ({ ts: f.firstSeen, kind: "field_added", text: `${trimPath(f.path)}: ${f.type}` }));
  const drifts = (await db.allByIndex("drifts", "signatureId", msg.signatureId))
    .map((d) => ({ ts: d.ts, kind: "drift", severity: d.severity, text: `${d.type.replace(/_/g, " ")} · ${trimPath(d.path)}` }));
  const events = [{ ts: rec.firstSeen, kind: "learned", text: "endpoint first learned" }, ...fields, ...drifts]
    .filter((e) => e.ts).sort((a, b) => a.ts - b.ts);
  return { events, label: rec.label };
}

// "How far have we drifted since we approved this?" — independent of any single
// response.
async function baselineDiff(msg) {
  const [rec, b] = await Promise.all([db.get("signatures", msg.signatureId), db.get("baselines", msg.signatureId)]);
  if (!rec || !b) return { error: "no baseline pinned" };
  return {
    label: rec.label, source: b.source, ts: b.ts, observations: b.observations,
    divergences: baselineDivergences(b, rec),
    requestDivergences: b.reqSchema && rec.reqSchema
      ? baselineDivergences({ ...b, schema: b.reqSchema }, { ...rec, schema: rec.reqSchema }) : [],
  };
}

async function importSpec(msg) {
  const { info, endpoints, warnings } = parseSpec(msg.text);
  await db.put("specs", { origin: msg.origin, importedAt: Date.now(), title: info.title || null,
    version: info.version || null, endpoints, warnings });
  return { ok: true, endpoints: endpoints.length, warnings, title: info.title || null };
}

// Adopt the declared contract as the approved baseline for every endpoint the
// spec describes. From here on, drift means "diverged from the spec", and no
// amount of observed traffic can move that bar.
async function pinSpecBaselines(msg) {
  const spec = await db.get("specs", msg.origin);
  if (!spec) return { error: "no spec imported" };
  const index = indexRecords(await recordsOf(msg.origin));
  const pinned = new Set();
  for (const ep of spec.endpoints) {
    for (const rec of recordsFor(ep, index)) {
      await db.put("baselines", makeBaseline({ ...rec, schema: ep.schema, reqSchema: ep.reqSchema }, SOURCE.spec, Date.now(),
        { specTitle: spec.title || null, pathTemplate: ep.pathTemplate }));
      pinned.add(rec.id);
    }
  }
  return { ok: true, pinned: pinned.size, declared: spec.endpoints.length };
}

const updateSignature = async (id, change) => {
  const rec = await db.get("signatures", id);
  if (!rec) return { error: "unknown endpoint" };
  const ok = change(rec) !== false;
  if (ok) await db.put("signatures", rec);
  return ok ? { ok } : { error: "field not found" };
};

const inRange = (v, lo, hi) => typeof v === "number" && v >= lo && v <= hi;

export const contractHandlers = {
  "tt:export": exportOne,
  "tt:exportBulk": async (msg) => ({ code: exportBulk(msg.format, await recordsOf(msg.origin)) }),
  "tt:schema": async (msg) => ({ rec: await db.get("signatures", msg.signatureId) }),
  "tt:timeline": timeline,
  "tt:envDiff": async (msg) => diffEnvironments(await recordsOf(msg.originA), await recordsOf(msg.originB)),

  "tt:setThresholds": async (msg) => {
    if (inRange(msg.presence, 0.5, 1)) { CONF.presence = msg.presence; await chrome.storage.local.set({ ttPresence: msg.presence }); }
    if (inRange(msg.minObs, 1, 1000)) { CONF.minObs = msg.minObs; await chrome.storage.local.set({ ttMinObs: msg.minObs }); }
    return { ok: true, presence: CONF.presence, minObs: CONF.minObs };
  },
  "tt:setSigThresholds": (msg) => updateSignature(msg.signatureId, (rec) => {
    rec.thresholds = {
      ...(inRange(msg.presence, 0.5, 1) ? { presence: msg.presence } : {}),
      ...(inRange(msg.minObs, 1, 1000) ? { minObs: msg.minObs } : {}),
    };
    if (!Object.keys(rec.thresholds).length) delete rec.thresholds;
  }),
  "tt:setVolatile": (msg) => updateSignature(msg.signatureId, (rec) =>
    (rec.schema?.root ? setVolatileAtPath(rec.schema.root, msg.path, msg.mode) : false)),

  "tt:markNoise": async (msg) => {
    await db.put("suppressions", { key: `${msg.signatureId}|${msg.eventKey}`, signatureId: msg.signatureId, eventKey: msg.eventKey });
    const d = msg.driftId != null && await db.get("drifts", msg.driftId);
    if (d) await db.put("drifts", { ...d, acknowledged: true });
    await refreshBadge(msg.origin);
    return { ok: true };
  },
  "tt:unmarkNoise": async (msg) => {
    await db.del("suppressions", `${msg.signatureId}|${msg.eventKey}`);
    const d = msg.driftId != null && await db.get("drifts", msg.driftId);
    if (d) await db.put("drifts", { ...d, acknowledged: false });
    await refreshBadge(msg.origin);
    return { ok: true };
  },
  "tt:acknowledge": async (msg) => { await acknowledgeAll(msg.origin); await refreshBadge(msg.origin); return { ok: true }; },

  "tt:pinBaseline": async (msg) => {
    const rec = await db.get("signatures", msg.signatureId);
    if (!rec?.schema) return { error: "nothing learned yet" };
    const b = makeBaseline(rec, SOURCE.pinned, Date.now());
    await db.put("baselines", b);
    return { ok: true, baseline: { source: b.source, ts: b.ts, observations: b.observations } };
  },
  "tt:unpinBaseline": async (msg) => { await db.del("baselines", msg.signatureId); return { ok: true }; },
  "tt:baselineDiff": baselineDiff,
  "tt:listBaselines": async (msg) => ({
    baselines: (await db.allByIndex("baselines", "origin", msg.origin))
      .map(({ id, label, source, ts, observations }) => ({ id, label, source, ts, observations })),
  }),

  "tt:importSpec": importSpec,
  "tt:forgetSpec": async (msg) => { await db.del("specs", msg.origin); return { ok: true }; },
  "tt:specReport": async (msg) => {
    const spec = await db.get("specs", msg.origin);
    if (!spec) return { error: "no spec imported for this origin" };
    return { ...diffSpecAgainstTraffic(spec.endpoints, await recordsOf(msg.origin)),
      importedAt: spec.importedAt, title: spec.title, warnings: spec.warnings };
  },
  "tt:pinSpecBaselines": pinSpecBaselines,

  // Query params whose VALUES split an endpoint into separate contracts.
  "tt:setDiscriminators": async (msg) => {
    setDiscriminators(Array.isArray(msg.list) ? msg.list : []);
    await chrome.storage.local.set({ ttDiscriminators: getDiscriminators() });
    return { ok: true, list: getDiscriminators() };
  },
  "tt:getDiscriminators": async () => ({ list: getDiscriminators() }),
};
