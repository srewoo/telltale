// Telltale — turn a spec file (JSON or YAML) into JSON text for the worker.
// The YAML parser is imported only when someone actually opens a YAML file.
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_NODES = 1_000_000;

// YAML aliases let a tiny file expand exponentially ("billion laughs"), and can
// form cycles. Count what serializing would visit before doing it.
function assertReasonableSize(doc) {
  let budget = MAX_NODES;
  const stack = [doc];
  while (stack.length) {
    if (--budget < 0) throw new Error("This YAML file expands to an unreasonable size.");
    const v = stack.pop();
    if (v && typeof v === "object") stack.push(...Object.values(v));
  }
}

export async function specToJSON(text) {
  if (text.length > MAX_BYTES) throw new Error("That file is too large to be an API spec (over 20 MB).");
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed || trimmed.startsWith("{")) return trimmed;
  const { load, CORE_SCHEMA } = await import("../src/vendor/js-yaml.js");
  let doc;
  try { doc = load(trimmed, { schema: CORE_SCHEMA }); }
  catch (e) { throw new Error(`Not valid YAML: ${e.reason || e.message}`, { cause: e }); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("That file is not an OpenAPI document.");
  assertReasonableSize(doc);
  return JSON.stringify(doc);
}
