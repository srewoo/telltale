// Telltale — schema (de)serialization for JSON transport.
//
// Accumulated inference nodes carry a `distinctValues` Set (used for the
// always-unique volatility heuristic). IndexedDB stores it fine via structured
// clone, but JSON.stringify silently drops it — which would turn a restored
// backup into a schema whose `.add()` throws on the next observation. These
// helpers make the round-trip lossless.

const SET_KEY = "$distinct";

function cloneNode(node, fn) {
  if (!node || typeof node !== "object") return node;
  const out = fn(node);
  if (node.children) {
    out.children = {};
    for (const k of Object.keys(node.children)) out.children[k] = cloneNode(node.children[k], fn);
  }
  if (node.element) out.element = cloneNode(node.element, fn);
  return out;
}

// Node -> plain JSON: Set becomes a sorted array under `$distinct`.
function nodeToJSON(node) {
  const out = { ...node };
  delete out.children; delete out.element;
  if (node.distinctValues instanceof Set) {
    delete out.distinctValues;
    out[SET_KEY] = [...node.distinctValues];
  }
  return out;
}

// Plain JSON -> node: `$distinct` becomes a Set again. Always produce a Set so
// a hand-written or legacy payload can't break mergeNode().
function nodeFromJSON(node) {
  const out = { ...node };
  const vals = Array.isArray(node[SET_KEY]) ? node[SET_KEY] : [];
  delete out[SET_KEY];
  out.distinctValues = new Set(vals);
  delete out.children; delete out.element;
  return out;
}

export function schemaToJSON(schema) {
  if (!schema) return null;
  return { ...schema, root: cloneNode(schema.root, nodeToJSON) };
}

export function schemaFromJSON(schema) {
  if (!schema) return null;
  return { ...schema, root: cloneNode(schema.root, nodeFromJSON) };
}

// Deep clone that preserves Sets — used when snapshotting a live schema into an
// immutable baseline. structuredClone handles Sets natively where available.
export function cloneSchema(schema) {
  if (!schema) return null;
  if (typeof structuredClone === "function") {
    try { return structuredClone(schema); } catch { /* fall through */ }
  }
  return schemaFromJSON(schemaToJSON(schema));
}

// Whole-record helpers (a signature record holds up to two schemas).
export function recordToJSON(rec) {
  return { ...rec, schema: schemaToJSON(rec.schema), reqSchema: schemaToJSON(rec.reqSchema) };
}
export function recordFromJSON(rec) {
  return { ...rec, schema: schemaFromJSON(rec.schema), reqSchema: schemaFromJSON(rec.reqSchema) };
}
