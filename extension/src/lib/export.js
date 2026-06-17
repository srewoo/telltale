// Telltale — schema export (F8b). Turns an accumulated schema into TypeScript,
// Zod, JSON Schema, or an OpenAPI 3.1 path fragment. Pure string generation
// (no eval / Function — Web Store safe).
import { dominantType, isNullable, isExpected, enumCandidate } from "./inference.js";

const tsName = (s) => {
  const c = s.replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
  return /^[A-Za-z]/.test(c) ? c : "Root";
};

// ---------- TypeScript ----------
export function toTypeScript(schema, label) {
  const root = schema.root;
  const name = tsName(label || "Root");
  return `export interface ${name} ${tsType(root, root?.seen || 1, 0)}`;
}
function tsType(node, parentSeen, depth) {
  if (!node) return "unknown";
  const t = dominantType(node);
  const nul = isNullable(node) ? " | null" : "";
  if (t === "object") {
    const ind = "  ".repeat(depth + 1);
    const lines = Object.keys(node.children || {}).map((k) => {
      const c = node.children[k];
      const opt = isExpected(c, node.seen) ? "" : "?";
      const safe = /^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k);
      return `${ind}${safe}${opt}: ${tsType(c, node.seen, depth + 1)};`;
    });
    return `{\n${lines.join("\n")}\n${"  ".repeat(depth)}}${nul}`;
  }
  if (t === "array") return `${tsType(node.element, node.seen, depth)}[]${nul}`;
  const en = enumCandidate(node);
  if (en && t === "string") return en.map((v) => JSON.stringify(v)).join(" | ") + nul;
  const prim = { integer: "number", number: "number", string: "string", boolean: "boolean" }[t] || "unknown";
  return prim + nul;
}

// ---------- Zod ----------
export function toZod(schema, label) {
  const name = label ? tsName(label) : "Schema";
  return `import { z } from "zod";\n\nexport const ${name} = ${zod(schema.root, schema.root?.seen || 1, 0)};`;
}
function zod(node, parentSeen, depth) {
  if (!node) return "z.unknown()";
  const t = dominantType(node);
  const wrap = (s) => isNullable(node) ? `${s}.nullable()` : s;
  if (t === "object") {
    const ind = "  ".repeat(depth + 1);
    const lines = Object.keys(node.children || {}).map((k) => {
      const c = node.children[k];
      const opt = isExpected(c, node.seen) ? "" : ".optional()";
      const safe = /^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k);
      return `${ind}${safe}: ${zod(c, node.seen, depth + 1)}${opt},`;
    });
    return wrap(`z.object({\n${lines.join("\n")}\n${"  ".repeat(depth)}})`);
  }
  if (t === "array") return wrap(`z.array(${zod(node.element, node.seen, depth)})`);
  const en = enumCandidate(node);
  if (en && t === "string") return wrap(`z.enum([${en.map((v) => JSON.stringify(v)).join(", ")}])`);
  const prim = { integer: "z.number().int()", number: "z.number()", string: "z.string()", boolean: "z.boolean()" }[t] || "z.unknown()";
  return wrap(prim);
}

// ---------- JSON Schema (draft 2020-12) ----------
export function toJSONSchema(schema, label) {
  const out = { $schema: "https://json-schema.org/draft/2020-12/schema", title: label, ...jsonNode(schema.root) };
  return JSON.stringify(out, null, 2);
}
function jsonNode(node) {
  if (!node) return {};
  const t = dominantType(node);
  const base = {};
  if (t === "object") {
    base.type = "object";
    base.properties = {};
    const required = [];
    for (const k of Object.keys(node.children || {})) {
      base.properties[k] = jsonNode(node.children[k]);
      if (isExpected(node.children[k], node.seen)) required.push(k);
    }
    if (required.length) base.required = required;
  } else if (t === "array") {
    base.type = "array"; base.items = jsonNode(node.element);
  } else {
    const map = { integer: "integer", number: "number", string: "string", boolean: "boolean" };
    base.type = map[t] || "string";
    const en = enumCandidate(node);
    if (en) base.enum = en;
    if (node.formats?.date) base.format = "date-time";
    else if (node.formats?.email) base.format = "email";
    else if (node.formats?.uuid) base.format = "uuid";
    else if (node.formats?.url) base.format = "uri";
  }
  if (isNullable(node) && base.type) base.type = [base.type, "null"];
  return base;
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
  const label = (sig.label || "Root").replace(/[^A-Za-z0-9]/g, "");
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
    return `// ${r.label}\nexport interface ${name} ${tsType(r.schema.root, r.schema.root.seen, 0)}`;
  });
  return `// Telltale — inferred contract module\n\n${blocks.join("\n\n")}\n`;
}

export function toOpenAPIDoc(recs) {
  const paths = {}, schemas = {};
  const used = new Set();
  for (const r of recs) {
    if (!r.schema?.root) continue;
    if (r.kind === "graphql") {
      schemas[uniqueName(tsName(r.label), used)] = jsonNode(r.schema.root);
      continue;
    }
    const method = (r.method || "get").toLowerCase();
    const path = r.path || "/";
    const status = (r.statusClass || "2xx").replace("xx", "00");
    paths[path] = paths[path] || {};
    paths[path][method] = paths[path][method] || { responses: {} };
    paths[path][method].responses[status] = {
      description: r.label || "response",
      content: { "application/json": { schema: jsonNode(r.schema.root) } },
    };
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
