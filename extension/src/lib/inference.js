// Telltale — schema inference + confidence + volatile detection (6.2/6.3/6.5).
// An accumulated node tracks presence/type/nullability/formats/enum across many
// single-sample shapes produced by the interceptor.

export const CONF = { minObs: 10, presence: 0.9, enumMax: 12, enumMinSamples: 8 };

const VOLATILE_NAME = /(_at$|At$|timestamp|^ts$|trace|nonce|cursor|etag|signature|requestId|reqId|_id$|Id$|token|expires|sessionId)/;

function blankNode() {
  return {
    types: {}, seen: 0, nullCount: 0,
    intCount: 0, floatCount: 0, formats: {},
    enumValues: {}, enumStable: true,
    children: {}, element: null, volatile: false,
    distinctValues: new Set(), valueSamples: 0,
  };
}

// Merge a single-sample shape node into the accumulated node. parentSeen = how
// many observations the parent has had (for presence ratio of children).
function mergeNode(acc, sample, ts) {
  if (!acc) { acc = blankNode(); if (ts) acc.firstSeen = ts; }
  acc.seen += 1;
  const t = sample.type;
  acc.types[t] = (acc.types[t] || 0) + 1;
  if (t === "null") acc.nullCount += 1;
  if (t === "number") { if (sample.int) acc.intCount += 1; else acc.floatCount += 1; }
  if (sample.fmt) acc.formats[sample.fmt] = (acc.formats[sample.fmt] || 0) + 1;

  // enum + volatility tracking from scalar samples (present only when not redacted)
  if ("v" in sample && (t === "string" || t === "number" || t === "boolean")) {
    const key = String(sample.v);
    acc.valueSamples += 1;
    acc.distinctValues.add(key);
    if (acc.enumStable) {
      acc.enumValues[key] = (acc.enumValues[key] || 0) + 1;
      if (Object.keys(acc.enumValues).length > CONF.enumMax) acc.enumStable = false;
    }
  }

  if (t === "object" && sample.children) {
    for (const k of Object.keys(sample.children)) {
      acc.children[k] = mergeNode(acc.children[k], sample.children[k], ts);
    }
  }
  if (t === "array" && sample.element) {
    acc.element = mergeNode(acc.element, sample.element, ts);
  }
  return acc;
}

// Decide volatility from name + value heuristics (6.5).
function markVolatile(name, node) {
  if (node.volatileOverride === "stable") { node.volatile = false; return; }
  if (node.volatileOverride === "volatile") { node.volatile = true; return; }
  let v = false;
  if (name && VOLATILE_NAME.test(name)) v = true;
  // always-unique high-entropy values across many samples
  if (node.valueSamples >= CONF.enumMinSamples &&
      node.distinctValues.size === node.valueSamples) v = true;
  if (node.formats.date || node.formats.uuid) v = true;
  node.volatile = v;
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

export function presenceRatio(node, parentSeen) {
  if (!parentSeen) return 0;
  return node.seen / parentSeen;
}

// A field is "expected" once it crosses the confidence threshold (6.3).
// conf may be a per-endpoint override; defaults to the global CONF.
export function isExpected(node, parentSeen, conf = CONF) {
  return node.seen >= conf.minObs && presenceRatio(node, parentSeen) >= conf.presence;
}

export function dominantType(node) {
  let best = "unknown", n = -1;
  for (const t of Object.keys(node.types)) {
    if (t === "null") continue;
    if (node.types[t] > n) { n = node.types[t]; best = t; }
  }
  if (best === "number") return node.floatCount > 0 ? "number" : "integer";
  return best;
}

export function isNullable(node) { return node.nullCount > 0; }

export function enumCandidate(node, conf = CONF) {
  if (!node.enumStable) return null;
  const keys = Object.keys(node.enumValues);
  if (keys.length === 0 || keys.length > conf.enumMax) return null;
  if (node.valueSamples < conf.enumMinSamples) return null;
  return keys;
}
