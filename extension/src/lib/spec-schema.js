// Telltale — JSON Schema (as used by OpenAPI 3.x and Swagger 2.0) converted to
// the accumulated-node format the inference engine produces, so drift
// detection, diffing and export work on declared contracts unchanged.
import { MAP_KEY } from "./shape.js";

// A declared contract is treated as if it had been observed this many times, so
// it clears the confidence gate (minObs) without special-casing every caller.
export const DECLARED_OBS = 100;
// Optional properties get a presence ratio well below the 0.9 threshold, which
// is exactly what `isExpected()` means by "optional".
const OPTIONAL_SEEN = Math.floor(DECLARED_OBS * 0.25);
const MAX_DEPTH = 12;
// Self-referencing schemas branch at every level; stop before that gets large.
const MAX_NODES = 20_000;

const own = (obj, k) => (obj && Object.hasOwn(obj, k) ? obj[k] : undefined);

function blank(seen) {
  return {
    types: {}, seen, nullCount: 0, intCount: 0, floatCount: 0, formats: {},
    enumValues: {}, enumStable: true, children: {}, element: null,
    volatile: false, distinctValues: new Set(), valueSamples: 0, declared: true,
  };
}

// Resolve local `$ref` chains; external and broken refs become "anything".
export function makeResolver(doc) {
  return function resolve(node) {
    let cur = node;
    const visited = new Set();
    while (cur && typeof cur.$ref === "string") {
      const ref = cur.$ref;
      if (!ref.startsWith("#/") || visited.has(ref)) return {};
      visited.add(ref);
      let target = doc;
      for (const seg of ref.slice(2).split("/")) {
        let key; try { key = decodeURIComponent(seg); } catch { key = seg; }
        target = own(target, key.replace(/~1/g, "/").replace(/~0/g, "~"));
        if (target == null) return {};
      }
      cur = target;
    }
    return cur || {};
  };
}

// OAS 3.1 allows several types at once; older dialects a single one.
function declaredTypes(js) {
  if (js.type) return [].concat(js.type).filter((t) => t !== "null");
  if (js.properties || js.additionalProperties) return ["object"];
  if (js.items) return ["array"];
  if (Array.isArray(js.enum) && js.enum.length) {
    return [...new Set(js.enum.filter((v) => v !== null).map((v) => typeof v))];
  }
  return [];
}
const allowsNull = (js) => js.nullable === true || js["x-nullable"] === true ||
  [].concat(js.type || []).includes("null") || (Array.isArray(js.enum) && js.enum.includes(null));

// Merge the object-ish members of allOf into one effective schema.
function flatten(js, resolve, depth) {
  if (depth > MAX_DEPTH || !Array.isArray(js?.allOf)) return js || {};
  const { allOf, ...rest } = js;
  const out = { ...rest, properties: { ...(js.properties || {}) }, required: [...(js.required || [])] };
  for (const part of allOf) {
    const p = flatten(resolve(part), resolve, depth + 1);
    Object.assign(out.properties, p.properties || {});
    if (Array.isArray(p.required)) out.required.push(...p.required);
    for (const k of ["type", "items", "enum", "format", "additionalProperties", "oneOf", "anyOf"]) {
      if (out[k] === undefined && p[k] !== undefined) out[k] = p[k];
    }
    if (allowsNull(p)) out.nullable = true;
  }
  if (!Object.keys(out.properties).length) delete out.properties;
  return out;
}

/**
 * One node that accepts everything any branch accepts. A property is required
 * only when every object branch requires it, so no legal variant of a
 * `oneOf` response is ever reported as drift.
 */
function mergeBranches(nodes, seen) {
  const out = blank(seen);
  const objects = nodes.filter((n) => n.types.object);
  for (const n of nodes) {
    for (const t of Object.keys(n.types)) out.types[t] = DECLARED_OBS;
    out.intCount = Math.max(out.intCount, n.intCount);
    out.floatCount = Math.max(out.floatCount, n.floatCount);
    out.nullCount = Math.max(out.nullCount, n.nullCount);
    Object.assign(out.formats, n.formats);
    Object.assign(out.enumValues, n.enumValues);
    out.valueSamples = Math.max(out.valueSamples, n.valueSamples);
  }
  // One branch without an enum means any string is allowed.
  if (nodes.some((n) => n.types.string && !Object.keys(n.enumValues).length)) { out.enumValues = {}; out.valueSamples = 0; }

  for (const k of new Set(objects.flatMap((n) => Object.keys(n.children)))) {
    const holders = objects.filter((n) => own(n.children, k));
    const required = holders.length === objects.length && holders.every((n) => n.children[k].seen >= n.types.object);
    out.children[k] = mergeBranches(holders.map((n) => n.children[k]), required ? DECLARED_OBS : OPTIONAL_SEEN);
  }
  const elements = nodes.map((n) => n.element).filter(Boolean);
  if (elements.length) out.element = mergeBranches(elements, DECLARED_OBS);
  return out;
}

function convertBranches(js, branches, resolve, seen, depth) {
  const { oneOf: _o, anyOf: _a, ...shared } = js;
  const nodes = branches.map((b) =>
    convert(Object.keys(shared).length ? { allOf: [shared, b] } : b, resolve, seen, depth + 1));
  const node = mergeBranches(nodes, seen);
  node.declaredAlternatives = branches.length;
  if (allowsNull(js)) node.nullCount = 1;
  return node;
}

function fillObject(node, js, resolve, depth) {
  // A child's presence is relative to its parent existing, so an optional
  // object can still have required members.
  node.types.object = DECLARED_OBS;
  const required = new Set(Array.isArray(js.required) ? js.required : []);
  for (const k of Object.keys(js.properties || {})) {
    if (k === "__proto__") continue;
    node.children[k] = convert(js.properties[k], resolve, required.has(k) ? DECLARED_OBS : OPTIONAL_SEEN, depth + 1);
  }
  const extra = js.additionalProperties;
  if (extra) node.children[MAP_KEY] = convert(extra === true ? {} : extra, resolve, 1, depth + 1);
}

const FORMATS = { "date-time": "date", date: "date", email: "email", uuid: "uuid", uri: "url", url: "url" };

// No declared type means every value conforms, null included.
function markAnything(node) { node.types.unknown = DECLARED_OBS; node.nullCount = 1; }

function convert(raw, resolve, seen, depth) {
  const node = blank(seen);
  resolve.budget -= 1;
  if (depth > MAX_DEPTH || resolve.budget < 0) { markAnything(node); node.capped = true; return node; }
  const js = flatten(resolve(raw), resolve, depth);
  const branches = js.oneOf || js.anyOf;
  if (Array.isArray(branches) && branches.length) return convertBranches(js, branches, resolve, seen, depth);

  if (allowsNull(js)) node.nullCount = 1;
  const types = declaredTypes(js);
  if (!types.length && !node.nullCount) markAnything(node);
  for (const t of types) {
    if (t === "object") fillObject(node, js, resolve, depth);
    else if (t === "array") {
      node.types.array = DECLARED_OBS;
      node.element = convert(js.items || {}, resolve, DECLARED_OBS, depth + 1);
    } else if (t === "integer") { node.types.number = DECLARED_OBS; node.intCount = DECLARED_OBS; }
    else if (t === "number") { node.types.number = DECLARED_OBS; node.floatCount = DECLARED_OBS; }
    else if (t === "boolean" || t === "string") node.types[t] = DECLARED_OBS;
    else markAnything(node);
  }
  if (FORMATS[js.format]) node.formats[FORMATS[js.format]] = seen;
  if (Array.isArray(js.enum)) {
    for (const v of js.enum) if (v !== null) node.enumValues[String(v)] = seen;
    node.valueSamples = seen;
  }
  return node;
}

export function schemaNodeFromJSONSchema(raw, resolve, seen = DECLARED_OBS, depth = 0) {
  resolve.budget = MAX_NODES;
  return convert(raw, resolve, seen, depth);
}
