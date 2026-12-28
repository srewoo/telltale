// Telltale — OpenAPI 3.x / Swagger 2.0 import + conformance diff (F15).
//
// "Your spec lies" is a more valuable report than "something changed since
// Tuesday". This module turns a published API document into per-endpoint
// contracts that can be compared with traffic or pinned as baselines.
//
// Input here is JSON. YAML is converted by the side panel (ui/spec-text.js), so
// the parser is never loaded into the service worker.
import { normalizePath } from "./signature.js";
import { diffSchemas } from "./envdiff.js";
import { DECLARED_OBS, makeResolver, schemaNodeFromJSONSchema } from "./spec-schema.js";

export { DECLARED_OBS, schemaNodeFromJSONSchema };

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"];

// "/users/{id}/orders/{orderId}" -> "/users/{param}/orders/{param}" so a spec
// path lines up with an observed, normalized path.
export function normalizeTemplate(template) {
  const withParams = String(template || "/").replace(/\{[^}]*\}/g, "{param}");
  // Run the observed-path normalizer too, so a spec that hard-codes an id
  // segment still matches (and so encoding is handled identically).
  return normalizePath(withParams);
}

function readDocument(input) {
  let doc = input;
  if (typeof input === "string") {
    const text = input.trim();
    if (!text) throw new Error("Spec is empty.");
    if (!text.startsWith("{")) throw new Error("Expected an OpenAPI document as JSON.");
    try { doc = JSON.parse(text); }
    catch (e) { throw new Error(`Spec is not valid JSON: ${e.message}`, { cause: e }); }
  }
  if (!doc || typeof doc !== "object") throw new Error("Spec is not an object.");
  if (!doc.openapi && !doc.swagger) throw new Error("Not an OpenAPI document (no `openapi` or `swagger` field).");
  if (doc.swagger && !String(doc.swagger).startsWith("2")) throw new Error(`Unsupported Swagger version ${doc.swagger}.`);
  return doc;
}

// ---- where the API is served ------------------------------------------------
function serverLocations(servers) {
  const hosts = [], bases = [];
  for (const s of servers || []) {
    const url = String(s?.url || "").replace(/\{([^}]+)\}/g, (_, v) => s.variables?.[v]?.default ?? "");
    try {
      const u = new URL(url, "https://relative.invalid");
      if (u.host !== "relative.invalid") hosts.push(u.host);
      bases.push(u.pathname.replace(/\/+$/, ""));
    } catch { /* unusable server entry */ }
  }
  return { hosts, bases };
}

function locationsFor(doc, pathItem, op) {
  if (doc.swagger) return { hosts: doc.host ? [doc.host] : [], bases: [String(doc.basePath || "").replace(/\/+$/, "")] };
  return serverLocations(op.servers || pathItem.servers || doc.servers);
}

// ---- document dialects -------------------------------------------------------
function jsonContent(content) {
  const type = Object.keys(content || {}).find((ct) => /[+/]json\b/i.test(ct));
  return type ? content[type]?.schema || null : null;
}
const responseSchema = (doc, res) => (doc.swagger ? res.schema || null : jsonContent(res.content));

function requestSchema(doc, pathItem, op, resolve) {
  if (!doc.swagger) return jsonContent(resolve(op.requestBody || {}).content);
  const body = [...(op.parameters || []), ...(pathItem.parameters || [])].map(resolve).find((p) => p.in === "body");
  return body?.schema || null;
}

const declared = (js, resolve) =>
  (js ? { root: schemaNodeFromJSONSchema(js, resolve), observations: DECLARED_OBS, declared: true } : null);

/**
 * Parse an OpenAPI 3.x or Swagger 2.0 document.
 * @param {string|object} input raw JSON text or an already-parsed document
 * @returns {{endpoints:Array, warnings:string[], info:{title?:string, version?:string}}}
 */
export function parseSpec(input) {
  const doc = readDocument(input);
  const resolve = makeResolver(doc);
  const warnings = [], endpoints = [];

  for (const template of Object.keys(doc.paths || {})) {
    const pathItem = resolve(doc.paths[template]);
    for (const method of METHODS.filter((m) => pathItem[m])) {
      const op = resolve(pathItem[method]);
      const normalizedPath = normalizeTemplate(template);
      const { hosts, bases } = locationsFor(doc, pathItem, op);
      let matched = false;
      for (const code of Object.keys(op.responses || {})) {
        // Only success responses describe the happy-path contract we observe.
        if (!/^2/.test(code) && code !== "default") continue;
        const js = responseSchema(doc, resolve(op.responses[code]));
        if (!js) continue;
        matched = true;
        endpoints.push({
          method: method.toUpperCase(), pathTemplate: template, normalizedPath, hosts, bases,
          statusClass: "2xx",
          label: `${method.toUpperCase()} ${normalizedPath}`,
          operationId: op.operationId || null,
          schema: declared(js, resolve),
          reqSchema: declared(requestSchema(doc, pathItem, op, resolve), resolve),
        });
      }
      if (!matched) warnings.push(`${method.toUpperCase()} ${template}: no JSON success response to compare against.`);
    }
  }
  if (!endpoints.length) throw new Error("No JSON success responses found in the spec — nothing to compare against.");
  return { endpoints, warnings, info: doc.info || {} };
}

// ---- matching declared endpoints to traffic ----------------------------------
export const specKey = (method, normalizedPath, statusClass) =>
  `${method}|${normalizedPath}|${statusClass || "2xx"}`;

const hostOf = (rec) => { try { return rec.host || new URL(rec.origin).host; } catch { return ""; } };

export function indexRecords(recs) {
  const index = new Map();
  for (const r of recs) {
    if (r.kind && r.kind !== "rest") continue;
    const key = specKey(r.method, r.path, r.statusClass);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(r);
  }
  return index;
}

/**
 * Learned records a declared endpoint describes: tried under the server's base
 * path first, on the declared host first. Several records can match when a
 * query parameter splits one path into separate contracts.
 */
export function recordsFor(ep, index) {
  for (const base of new Set([...(ep.bases || []), ""])) {
    const path = base ? normalizeTemplate(base + ep.pathTemplate) : ep.normalizedPath;
    const found = index.get(specKey(ep.method, path, ep.statusClass)) || [];
    if (!found.length) continue;
    const declaredHost = found.filter((r) => ep.hosts?.includes(hostOf(r)));
    if (declaredHost.length) return declaredHost;
    const samePage = found.filter((r) => !r.host);
    // The spec may list only production while you browse staging.
    return samePage.length ? samePage : found.filter((r) => r.host === found[0].host);
  }
  return [];
}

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
  // Only REST endpoints are describable by an OpenAPI path item.
  const skipped = recs.filter((r) => r.kind && r.kind !== "rest").map((r) => ({ label: r.label, kind: r.kind }));
  const rest = recs.filter((r) => !r.kind || r.kind === "rest");
  const index = indexRecords(rest);
  const matched = [], onlyInSpec = [], covered = new Set();

  for (const ep of endpoints) {
    const key = specKey(ep.method, ep.normalizedPath, ep.statusClass);
    const found = recordsFor(ep, index);
    if (!found.length) onlyInSpec.push({ key, label: ep.label, operationId: ep.operationId });
    for (const rec of found) {
      covered.add(rec);
      const divergences = diffSchemas(ep.schema, rec.schema, { reference: true })
        .map((d) => ({ ...d, kind: KIND[d.kind] || d.kind, spec: d.a, observed: d.b }));
      matched.push({ key, label: rec.label, signatureId: rec.id, divergences, observations: rec.schema?.observations || 0 });
    }
  }

  // Traffic to a host this spec never matched belongs to somebody else's API.
  const coveredHosts = new Set([...covered].map(hostOf));
  const onlyInTraffic = [];
  for (const r of rest.filter((x) => !covered.has(x))) {
    if (r.host && !coveredHosts.has(r.host)) skipped.push({ label: r.label, kind: "other-host" });
    else onlyInTraffic.push({ key: specKey(r.method, r.path, r.statusClass), label: r.label, signatureId: r.id });
  }

  const diverging = matched.filter((m) => m.divergences.length).length;
  return {
    matched, onlyInSpec, onlyInTraffic, skipped,
    summary: {
      declared: endpoints.length, observed: rest.length,
      conforming: matched.length - diverging, diverging,
      undocumented: onlyInTraffic.length, unimplemented: onlyInSpec.length,
    },
  };
}
