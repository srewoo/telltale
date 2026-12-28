// Telltale — schema inference + confidence + volatile detection (6.2/6.3/6.5).
// An accumulated node tracks presence/type/nullability/formats/enum across many
// single-sample shapes produced by the interceptor.
import { sampleValues, magnitudeOf } from "./shape.js";

export const CONF = {
  minObs: 10, presence: 0.9, enumMax: 12, enumMinSamples: 8,
  settleObs: 3,        // observations before a type change or new field can alert
  rangeMinObs: 20,     // numeric samples before a magnitude jump can alert
};
// Distinct values remembered while deciding "always unique". Bounded: after this
// many the answer is known and the values are dropped.
export const DISTINCT_MAX = 50;
// A type seen this often is part of the contract, not a surprise.
const KNOWN_TYPE_MIN = 3;

const VOLATILE_NAME = /(_at$|At$|timestamp|^ts$|trace|nonce|cursor|etag|signature|requestId|reqId|_id$|Id$|token|expires|sessionId)/;
// Per-request noise whose very presence is unreliable. A `userId` has volatile
// VALUES but a stable presence and type; these have neither.
const EPHEMERAL_NAME = /(trace|nonce|cursor|etag|signature|req(uest)?_?id|correlation|csrf|expires|session_?id|^ts$|timestamp|(next|prev|page)_?token)/i;

const own = (obj, k) => (obj && Object.hasOwn(obj, k) ? obj[k] : undefined);
const bump = (obj, k) => { obj[k] = (own(obj, k) || 0) + 1; };

function blankNode() {
  return {
    types: {}, seen: 0, nullCount: 0, partialCount: 0,
    intCount: 0, floatCount: 0, formats: {},
    enumValues: {}, enumStable: true,
    children: {}, element: null, volatile: false,
    distinctValues: new Set(), valueSamples: 0,
  };
}

// Track enum candidates and "always unique" without keeping an ever-growing
// list of what the API returned.
function mergeValues(acc, sample) {
  const vs = sampleValues(sample);
  if (!vs.length) return;
  if (!acc.repeats && !acc.highEntropy && acc.distinctValues.size < acc.valueSamples) acc.repeats = true;
  acc.valueSamples += 1;

  if (vs.length > 1) acc.repeats = true;      // array items: uniqueness is per item, not per response
  if (!acc.repeats && !acc.highEntropy) {
    acc.distinctValues.add(String(vs[0]));
    if (acc.distinctValues.size < acc.valueSamples) acc.repeats = true;
    else if (acc.distinctValues.size >= DISTINCT_MAX) acc.highEntropy = true;
  }
  if (acc.repeats || acc.highEntropy) acc.distinctValues.clear();

  if (sample.type === "string" && acc.enumStable) {
    for (const v of vs) bump(acc.enumValues, v);
    if (Object.keys(acc.enumValues).length > CONF.enumMax) { acc.enumStable = false; acc.enumValues = {}; }
  }
}

function mergeFingerprints(acc, sample) {
  if (!sample.hs) return;
  acc.hashSamples = (acc.hashSamples || 0) + 1;
  if (acc.hashStable === false) return;
  acc.enumHashes = acc.enumHashes || {};
  for (const h of sample.hs) bump(acc.enumHashes, h);
  if (Object.keys(acc.enumHashes).length > CONF.enumMax) { acc.hashStable = false; acc.enumHashes = {}; }
}

function mergeMagnitude(acc, sample) {
  const m = magnitudeOf(sample);
  if (!m) return;
  const prev = acc.mag || { hi: m.hi, neg: 0, n: 0 };
  acc.mag = { hi: Math.max(prev.hi, m.hi), neg: prev.neg + (m.neg ? 1 : 0), n: prev.n + 1 };
}

// Merge a single-sample shape node into the accumulated node.
function mergeNode(acc, sample, ts) {
  if (!acc) { acc = blankNode(); if (ts) acc.firstSeen = ts; }
  acc.seen += 1;
  const t = sample.type;
  if (t === "union") for (const m of sample.of) bump(acc.types, m);
  else bump(acc.types, t);
  if (t === "null" || sample.nullable) acc.nullCount += 1;
  if (sample.partial) acc.partialCount = (acc.partialCount || 0) + 1;
  if (t === "number") {
    if (sample.int) acc.intCount += 1; else acc.floatCount += 1;
    mergeMagnitude(acc, sample);
  }
  if (sample.fmt) bump(acc.formats, sample.fmt);
  mergeValues(acc, sample);
  mergeFingerprints(acc, sample);

  if (t === "object" && sample.children) {
    for (const k of Object.keys(sample.children)) {
      acc.children[k] = mergeNode(own(acc.children, k), sample.children[k], ts);
    }
  }
  if (t === "array" && sample.element) acc.element = mergeNode(acc.element, sample.element, ts);
  return acc;
}

// Decide volatility from name + value heuristics (6.5).
function markVolatile(name, node) {
  if (node.volatileOverride) {
    node.volatile = node.volatileOverride === "volatile";
    node.ephemeral = node.volatile;
    return;
  }
  node.ephemeral = !!name && EPHEMERAL_NAME.test(name);
  const alwaysUnique = node.valueSamples >= CONF.enumMinSamples && !node.repeats &&
    (node.highEntropy === true || node.distinctValues.size === node.valueSamples);
  // Ids and timestamps are labels, not quantities: their size means nothing.
  node.idLike = !!name && (VOLATILE_NAME.test(name) || /^id$/i.test(name));
  node.volatile = node.ephemeral || (!!name && VOLATILE_NAME.test(name)) || alwaysUnique ||
    !!(node.formats.date || node.formats.uuid);
}

// Roll the per-observation merge for a whole signature schema.
export function observe(schema, sample, ts) {
  if (!schema) schema = { root: null, observations: 0 };
  schema.observations += 1;
  schema.root = mergeNode(schema.root, sample, ts);
  finalizeVolatility(schema.root, null);
  return schema;
}

// F11 — flatten field first-seen timestamps for the per-endpoint timeline.
export function fieldFirstSeen(schema) {
  const out = [];
  const walk = (node, path) => {
    if (!node) return;
    if (node.firstSeen && path !== "$") out.push({ path, firstSeen: node.firstSeen, type: dominantType(node) });
    for (const k of Object.keys(node.children || {})) walk(node.children[k], `${path}.${k}`);
    if (node.element) walk(node.element, `${path}[]`);
  };
  walk(schema?.root, "$");
  return out.sort((a, b) => a.firstSeen - b.firstSeen);
}

function finalizeVolatility(node, name) {
  if (!node) return;
  markVolatile(name, node);
  for (const k of Object.keys(node.children || {})) finalizeVolatility(node.children[k], k);
  if (node.element) finalizeVolatility(node.element, name ? name + "[]" : "[]");
}

// Share of parents carrying this field. An array response where only some items
// have it counts against it.
export function presenceRatio(node, parentSeen) {
  if (!parentSeen) return 0;
  return (node.seen - (node.partialCount || 0)) / parentSeen;
}

// How many times a node was actually an object — the right denominator for its
// children, since a null parent says nothing about them.
export const objectCount = (node) => node?.types?.object || node?.seen || 0;

// A field is "expected" once it crosses the confidence threshold (6.3).
// conf may be a per-endpoint override; defaults to the global CONF.
export function isExpected(node, parentSeen, conf = CONF) {
  return node.seen >= conf.minObs && presenceRatio(node, parentSeen) >= conf.presence;
}

// `union` only appears in records written before v1.2, which stored it as if it
// were a type of its own.
const isRealType = (t) => t !== "null" && t !== "union" && t !== "unknown";
const refine = (node, t) => (t !== "number" ? t : node.floatCount > 0 ? "number" : "integer");

export function dominantType(node) {
  let best = "unknown", n = -1;
  for (const t of Object.keys(node.types)) {
    if (isRealType(t) && node.types[t] > n) { n = node.types[t]; best = t; }
  }
  return refine(node, best);
}

// Every type established for this field, dominant first.
export function knownTypes(node) {
  const dom = dominantType(node);
  if (dom === "unknown") return [];
  const others = Object.keys(node.types)
    .filter((t) => isRealType(t) && node.types[t] >= KNOWN_TYPE_MIN)
    .map((t) => refine(node, t)).filter((t) => t !== dom);
  return [dom, ...others];
}

export function isNullable(node) { return node.nullCount > 0; }

const settled = (count, samples, conf) =>
  count > 0 && count <= conf.enumMax && samples >= conf.enumMinSamples && count <= samples / 2;

// Known string values, when the set is small and values keep recurring.
export function enumCandidate(node, conf = CONF) {
  if (!node.enumStable) return null;
  const keys = Object.keys(node.enumValues);
  if (node.declared) return keys.length ? keys : null;
  if (dominantType(node) !== "string") return null;
  return settled(keys.length, node.valueSamples, conf) ? keys : null;
}

// The shapes-only counterpart: fingerprints of the known values.
export function enumFingerprints(node, conf = CONF) {
  if (node.hashStable === false || !node.enumHashes) return null;
  const keys = Object.keys(node.enumHashes);
  return settled(keys.length, node.hashSamples || 0, conf) ? keys : null;
}
