// Telltale — schema export (F8b). Turns an accumulated schema into TypeScript,
// Zod, JSON Schema, or an OpenAPI 3.1 path fragment. Pure string generation
// (no eval / Function — Web Store safe).
import { knownTypes, isNullable, isExpected, enumCandidate, objectCount } from "./inference.js";
import { MAP_KEY } from "./shape.js";

const tsName = (s) => {
  const c = s.replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
  return /^[A-Za-z]/.test(c) ? c : "Root";
};

const isIdent = (k) => /^[A-Za-z_$][\w$]*$/.test(k);
const keyOf = (k) => (isIdent(k) ? k : JSON.stringify(k));
const mapValue = (node) => (Object.hasOwn(node.children || {}, MAP_KEY) ? node.children[MAP_KEY] : null);
const optional = (node, k) => !isExpected(node.children[k], objectCount(node));

// ---------- TypeScript ----------
// A root that isn't an object can't be an `interface` body.
function tsDeclaration(name, root) {
  const plain = root && knownTypes(root).join() === "object" && !isNullable(root) && !mapValue(root);
  return plain ? `export interface ${name} ${tsType(root, 0)}` : `export type ${name} = ${tsType(root, 0)};`;
}
export function toTypeScript(schema, label) {
  return tsDeclaration(tsName(label || "Root"), schema.root);
}
function tsType(node, depth) {
  if (!node) return "unknown";
  const parts = [...new Set(knownTypes(node).map((t) => tsOne(node, t, depth)))];
  if (!parts.length) return isNullable(node) ? "null" : "unknown";
  if (isNullable(node)) parts.push("null");
  return parts.join(" | ");
}
function tsOne(node, t, depth) {
  if (t === "object") {
    const map = mapValue(node);
    if (map) return `Record<string, ${tsType(map, depth)}>`;
    const ind = "  ".repeat(depth + 1);
    const lines = Object.keys(node.children || {})
      .map((k) => `${ind}${keyOf(k)}${optional(node, k) ? "?" : ""}: ${tsType(node.children[k], depth + 1)};`);
    return `{\n${lines.join("\n")}\n${"  ".repeat(depth)}}`;
  }
  if (t === "array") {
    const el = tsType(node.element, depth);
    // `string | null[]` would mean "a string, or an array of null".
    return /^[\w.]+$/.test(el) || (el.startsWith("{") && el.endsWith("}")) ? `${el}[]` : `(${el})[]`;
  }
  const en = enumCandidate(node);
  if (en && t === "string") return en.map((v) => JSON.stringify(v)).join(" | ");
  return { integer: "number", number: "number", string: "string", boolean: "boolean" }[t] || "unknown";
}

// ---------- Zod ----------
export function toZod(schema, label) {
  const name = label ? tsName(label) : "Schema";
  return `import { z } from "zod";\n\nexport const ${name} = ${zod(schema.root, 0)};`;
}
function zod(node, depth) {
  if (!node) return "z.unknown()";
  const parts = knownTypes(node).map((t) => zodOne(node, t, depth));
  if (!parts.length) return isNullable(node) ? "z.null()" : "z.unknown()";
  const s = parts.length > 1 ? `z.union([${parts.join(", ")}])` : parts[0];
  return isNullable(node) ? `${s}.nullable()` : s;
}
function zodOne(node, t, depth) {
  if (t === "object") {
    const map = mapValue(node);
    if (map) return `z.record(z.string(), ${zod(map, depth)})`;
    const ind = "  ".repeat(depth + 1);
    const lines = Object.keys(node.children || {})
      .map((k) => `${ind}${keyOf(k)}: ${zod(node.children[k], depth + 1)}${optional(node, k) ? ".optional()" : ""},`);
    return `z.object({\n${lines.join("\n")}\n${"  ".repeat(depth)}})`;
  }
  if (t === "array") return `z.array(${zod(node.element, depth)})`;
  const en = enumCandidate(node);
  if (en && t === "string") return `z.enum([${en.map((v) => JSON.stringify(v)).join(", ")}])`;
  return { integer: "z.number().int()", number: "z.number()", string: "z.string()", boolean: "z.boolean()" }[t] || "z.unknown()";
}

// ---------- JSON Schema (draft 2020-12) ----------
export function toJSONSchema(schema, label) {
  const out = { $schema: "https://json-schema.org/draft/2020-12/schema", title: label, ...jsonNode(schema.root) };
  return JSON.stringify(out, null, 2);
}
function jsonNode(node) {
  if (!node) return {};
  const types = knownTypes(node);
  if (!types.length) return isNullable(node) ? { type: "null" } : {};
  if (types.length > 1) {
    const anyOf = types.map((t) => jsonOne(node, t));
    return { anyOf: isNullable(node) ? [...anyOf, { type: "null" }] : anyOf };
  }
  const base = jsonOne(node, types[0]);
  if (isNullable(node) && base.type) {
    base.type = [base.type, "null"];
    if (base.enum) base.enum = [...base.enum, null];   // enum applies to null too
  }
  return base;
}
function jsonOne(node, t) {
  if (t === "object") {
    const map = mapValue(node);
    if (map) return { type: "object", additionalProperties: jsonNode(map) };
    const properties = {};
    for (const k of Object.keys(node.children || {})) properties[k] = jsonNode(node.children[k]);
    const required = Object.keys(properties).filter((k) => !optional(node, k));
    return { type: "object", properties, ...(required.length ? { required } : {}) };
  }
  if (t === "array") return { type: "array", items: jsonNode(node.element) };
  if (t !== "string") return { type: t };
  const en = enumCandidate(node);
  const fmt = [["date", "date-time"], ["email", "email"], ["uuid", "uuid"], ["url", "uri"]].find(([f]) => node.formats?.[f]);
  return { type: "string", ...(en ? { enum: en } : {}), ...(fmt ? { format: fmt[1] } : {}) };
}

// ---------- OpenAPI 3.1 path fragment ----------
export function toOpenAPI(schema, sig) {
  const method = (sig.method || "get").toLowerCase();
  const path = sig.path || "/";
  const status = (sig.statusClass || "2xx").replace("xx", "00");
  const doc = {
    openapi: "3.1.0",
    paths: {
      [path]: {
        [method]: {
          responses: {
            [status]: {
              description: sig.label || "response",
              content: { "application/json": { schema: jsonNode(schema.root) } },
            },
          },
        },
      },
    },
  };
  return JSON.stringify(doc, null, 2);
}

export function exportAs(format, schema, sig) {
  const label = sig.label || "Root";
  switch (format) {
    case "ts": return toTypeScript(schema, label);
    case "zod": return toZod(schema, label);
    case "json": return toJSONSchema(schema, sig.label);
    case "oas": return toOpenAPI(schema, sig);
    default: return "";
  }
}

// ---------- F10: bulk export for a whole origin ----------
function uniqueName(base, used) {
  let n = base || "Root", i = 2;
  while (used.has(n)) n = `${base}${i++}`;
  used.add(n); return n;
}

export function toTSModule(recs) {
  const used = new Set();
  const blocks = recs.filter((r) => r.schema?.root).map((r) => {
    const name = uniqueName(tsName(r.label || "Root"), used);
    return `// ${String(r.label).replace(/[\r\n\u2028\u2029]/g, " ")}\n${tsDeclaration(name, r.schema.root)}`;
  });
  return `// Telltale — inferred contract module\n\n${blocks.join("\n\n")}\n`;
}

// Several learned endpoints can land on one OpenAPI operation (another API host,
// or a discriminating query value). Keep every variant instead of the last one.
function addResponse(op, status, description, schema) {
  const prev = op.responses[status];
  if (!prev) {
    op.responses[status] = { description, content: { "application/json": { schema } } };
    return;
  }
  const media = prev.content["application/json"];
  const variants = media.schema["x-telltale-merged"] ? media.schema.oneOf : [media.schema];
  media.schema = { oneOf: [...variants, schema], "x-telltale-merged": true };
  prev.description += `; ${description}`;
}

export function toOpenAPIDoc(recs) {
  const paths = {}, schemas = {};
  const used = new Set();
  for (const r of recs) {
    if (!r.schema?.root) continue;
    // Only REST maps onto path items; the rest is still useful as schemas.
    if (r.kind && r.kind !== "rest") {
      schemas[uniqueName(tsName(r.label), used)] = jsonNode(r.schema.root);
      continue;
    }
    const item = (paths[r.path || "/"] ||= {});
    const op = (item[(r.method || "get").toLowerCase()] ||= { responses: {} });
    if (r.host) {
      const url = `https://${r.host}`;
      op.servers = op.servers || [];
      if (!op.servers.some((s) => s.url === url)) op.servers.push({ url });
    }
    addResponse(op, (r.statusClass || "2xx").replace("xx", "00"), r.label || "response", jsonNode(r.schema.root));
    if (r.reqSchema?.root) op.requestBody = { content: { "application/json": { schema: jsonNode(r.reqSchema.root) } } };
  }
  const doc = { openapi: "3.1.0", info: { title: "Telltale inferred contract", version: "1.0.0" }, paths };
  if (Object.keys(schemas).length) doc.components = { schemas };
  return JSON.stringify(doc, null, 2);
}

export function exportBulk(format, recs) {
  switch (format) {
    case "ts": return toTSModule(recs);
    case "oas": return toOpenAPIDoc(recs);
    default: return toOpenAPIDoc(recs);
  }
}
