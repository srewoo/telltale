// Telltale — OpenAPI spec import + conformance diff (F15).
//
// "Your spec lies" is a more valuable report than "something changed since
// Tuesday". This module turns a published OpenAPI 3.x document into the same
// accumulated-node format the inference engine produces, so every downstream
// consumer (drift detection, schema diff, export) works on declared contracts
// for free — and a declared schema can be pinned as a baseline.
//
// JSON only: parsing YAML would mean shipping a parser, and the store package
// stays dependency-free. The UI tells the user to convert.
import { normalizePath } from "./signature.js";
import { diffSchemas } from "./envdiff.js";

// A declared contract is treated as if it had been observed this many times, so
// it clears the confidence gate (minObs) without special-casing every caller.
export const DECLARED_OBS = 100;
// Optional properties get a presence ratio well below the 0.9 threshold, which
// is exactly what `isExpected()` means by "optional".
const OPTIONAL_SEEN = Math.floor(DECLARED_OBS * 0.25);
const MAX_DEPTH = 12;

function blank(seen) {
  return {
    types: {}, seen, nullCount: 0, intCount: 0, floatCount: 0, formats: {},
    enumValues: {}, enumStable: true, children: {}, element: null,
    volatile: false, distinctValues: new Set(), valueSamples: 0, declared: true,
  };
}

// "/users/{id}/orders/{orderId}" -> "/users/{param}/orders/{param}" so a spec
// path lines up with an observed, normalized path.
export function normalizeTemplate(template) {
  const withParams = String(template || "/").replace(/\{[^}]*\}/g, "{param}");
  // Run the observed-path normalizer too, so a spec that hard-codes an id
  // segment still matches (and so encoding is handled identically).
  return normalizePath(withParams);
}

// ---- $ref resolution -------------------------------------------------------
function makeResolver(doc) {
  const seen = new Set();
  return function resolve(node) {
    let cur = node, hops = 0;
    while (cur && typeof cur.$ref === "string") {
      if (++hops > 20) return {};                     // pathological ref chain
      const ref = cur.$ref;
      if (!ref.startsWith("#/")) return {};           // external refs unsupported
      if (seen.has(ref) && hops > 1) return {};
      seen.add(ref);
      let target = doc;
      for (const seg of ref.slice(2).split("/")) {
        target = target?.[decodeURIComponent(seg.replace(/~1/g, "/").replace(/~0/g, "~"))];
        if (target == null) return {};
      }
      cur = target;
    }
    return cur || {};
  };
}

// ---- JSON Schema -> accumulated node ---------------------------------------
function declaredType(js) {
  // OAS 3.1 allows a type array (incl. "null"); 3.0 uses `nullable: true`.
  const t = Array.isArray(js.type) ? js.type.filter((x) => x !== "null")[0] : js.type;
  if (t) return t;
  if (js.properties || js.additionalProperties) return "object";
  if (js.items) return "array";
  if (Array.isArray(js.enum) && js.enum.length) return typeof js.enum[0] === "number" ? "number" : "string";
  return null;
}
function isNullableDecl(js) {
  if (js.nullable === true) return true;
  if (Array.isArray(js.type) && js.type.includes("null")) return true;
  return false;
}

// Merge the object-ish members of allOf into one effective schema.
function flatten(js, resolve, depth) {
  if (depth > MAX_DEPTH || !js) return js || {};
  if (!Array.isArray(js.allOf)) return js;
  const out = { ...js, properties: { ...(js.properties || {}) }, required: [...(js.required || [])] };
  delete out.allOf;
  for (const part of js.allOf) {
    const p = flatten(resolve(part), resolve, depth + 1);
    Object.assign(out.properties, p.properties || {});
    if (Array.isArray(p.required)) out.required.push(...p.required);
    if (!out.type && p.type) out.type = p.type;
    if (p.items && !out.items) out.items = p.items;
    if (p.nullable) out.nullable = true;
  }
  return out;
}

export function schemaNodeFromJSONSchema(rawJs, resolve, seen = DECLARED_OBS, depth = 0) {
  const node = blank(seen);
  if (depth > MAX_DEPTH) { node.types.object = seen; node.capped = true; return node; }
  let js = flatten(resolve(rawJs), resolve, depth);
  // oneOf/anyOf: take the first branch as the representative shape and record
  // the alternation so a diff can say "spec allows N shapes here".
  const alt = js.oneOf || js.anyOf;
  if (Array.isArray(alt) && alt.length) {
    const first = flatten(resolve(alt[0]), resolve, depth);
    js = { ...first, ...(js.nullable ? { nullable: true } : {}) };
    node.declaredAlternatives = alt.length;
  }
  if (isNullableDecl(js)) node.nullCount = 1;

  const t = declaredType(js);
  if (t === "object") {
    node.types.object = seen;
    const required = new Set(Array.isArray(js.required) ? js.required : []);
    for (const k of Object.keys(js.properties || {})) {
      const childSeen = required.has(k) ? seen : Math.min(OPTIONAL_SEEN, Math.max(1, seen - 1));
      node.children[k] = schemaNodeFromJSONSchema(js.properties[k], resolve, childSeen, depth + 1);
    }
  } else if (t === "array") {
    node.types.array = seen;
    node.element = schemaNodeFromJSONSchema(js.items || {}, resolve, seen, depth + 1);
  } else if (t === "integer") {
    node.types.number = seen; node.intCount = seen;
  } else if (t === "number") {
    node.types.number = seen; node.floatCount = seen;
  } else if (t === "boolean" || t === "string") {
    node.types[t] = seen;
  } else {
    node.types.unknown = seen;
  }

  if (js.format) {
    const fmt = { "date-time": "date", date: "date", email: "email", uuid: "uuid", uri: "url", url: "url" }[js.format];
    if (fmt) node.formats[fmt] = seen;
  }
  if (Array.isArray(js.enum) && js.enum.length) {
    for (const v of js.enum) node.enumValues[String(v)] = seen;
    node.valueSamples = seen;
    node.enumStable = true;
  }
  return node;
}

// ---- document -> endpoints -------------------------------------------------
const METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"];

function jsonContent(content) {
  if (!content) return null;
  for (const ct of Object.keys(content)) {
    if (/[+/]json\b/i.test(ct)) return content[ct]?.schema || null;
  }
  return null;
}

/**
 * Parse an OpenAPI 3.x document.
 * @param {string|object} input raw JSON text or an already-parsed document
 * @returns {{endpoints:Array, warnings:string[], info:object}}
 */
export function parseSpec(input) {
  let doc = input;
  if (typeof input === "string") {
    const text = input.trim();
    if (!text) throw new Error("Spec is empty.");
    if (!text.startsWith("{")) {
      throw new Error("Only JSON OpenAPI documents are supported — convert your YAML to JSON first.");
    }
    try { doc = JSON.parse(text); }
    catch (e) { throw new Error(`Spec is not valid JSON: ${e.message}`); }
  }
  if (!doc || typeof doc !== "object") throw new Error("Spec is not an object.");
  if (!doc.openapi && !doc.swagger) throw new Error("Not an OpenAPI document (no `openapi` field).");
  if (doc.swagger) throw new Error("Swagger 2.0 is not supported — convert to OpenAPI 3.x first.");

  const resolve = makeResolver(doc);
  const warnings = [];
  const endpoints = [];

  for (const template of Object.keys(doc.paths || {})) {
    const pathItem = resolve(doc.paths[template]) || {};
    for (const method of METHODS) {
      const op = pathItem[method];
      if (!op) continue;
      const responses = resolve(op).responses || {};
      let matched = false;
      for (const code of Object.keys(responses)) {
        // Only success responses describe the happy-path contract we observe.
        if (!/^2/.test(code) && code !== "2XX" && code !== "default") continue;
        const res = resolve(responses[code]);
        const js = jsonContent(res.content);
        if (!js) continue;
        matched = true;
        const normalizedPath = normalizeTemplate(template);
        const reqJs = jsonContent(resolve(op.requestBody || {}).content);
        endpoints.push({
          method: method.toUpperCase(),
          pathTemplate: template,
          normalizedPath,
          statusClass: code === "default" ? "2xx" : `${code[0]}xx`,
          label: `${method.toUpperCase()} ${normalizedPath}`,
          operationId: op.operationId || null,
          schema: { root: schemaNodeFromJSONSchema(js, resolve), observations: DECLARED_OBS, declared: true },
          reqSchema: reqJs
            ? { root: schemaNodeFromJSONSchema(reqJs, resolve), observations: DECLARED_OBS, declared: true }
            : null,
        });
      }
      if (!matched) warnings.push(`${method.toUpperCase()} ${template}: no JSON success response to compare against.`);
    }
  }
  if (!endpoints.length) {
    throw new Error("No JSON success responses found in the spec — nothing to compare against.");
  }
  return { endpoints, warnings, info: doc.info || {} };
}

// ---- conformance diff ------------------------------------------------------
export const specKey = (method, normalizedPath, statusClass) =>
  `${method}|${normalizedPath}|${statusClass || "2xx"}`;

const KIND = {
  only_in_a: "declared_but_never_seen",
  only_in_b: "undeclared_in_spec",
  presence: "declared_required_but_often_missing",
};

/**
 * Compare a parsed spec against learned signature records for one origin.
 * `a` in each divergence is the SPEC, `b` is observed traffic.
 */
export function diffSpecAgainstTraffic(endpoints, recs) {
  const byKey = new Map();
  const skipped = [];
  for (const r of recs) {
    // Only REST endpoints are describable by an OpenAPI path item.
    if (r.kind && r.kind !== "rest") { skipped.push({ label: r.label, kind: r.kind }); continue; }
    byKey.set(specKey(r.method, r.path, r.statusClass), r);
  }
  const matched = [], onlyInSpec = [], onlyInTraffic = new Set(byKey.keys());

  for (const ep of endpoints) {
    const key = specKey(ep.method, ep.normalizedPath, ep.statusClass);
    const rec = byKey.get(key);
    if (!rec) { onlyInSpec.push({ key, label: ep.label, operationId: ep.operationId }); continue; }
    onlyInTraffic.delete(key);
    const divergences = diffSchemas(ep.schema, rec.schema, { reference: true })
      .map((d) => ({ ...d, kind: KIND[d.kind] || d.kind, spec: d.a, observed: d.b }));
    matched.push({ key, label: rec.label, signatureId: rec.id, divergences, observations: rec.schema?.observations || 0 });
  }

  return {
    matched,
    onlyInSpec,
    onlyInTraffic: [...onlyInTraffic].map((k) => ({ key: k, label: byKey.get(k).label, signatureId: byKey.get(k).id })),
    skipped,
    summary: {
      declared: endpoints.length,
      observed: byKey.size,
      conforming: matched.filter((m) => !m.divergences.length).length,
      diverging: matched.filter((m) => m.divergences.length).length,
      undocumented: onlyInTraffic.size,
      unimplemented: onlyInSpec.length,
    },
  };
}
