// Telltale — cross-environment contract diff (F13). Given two accumulated
// schemas for the same endpoint signature in different environments, report
// where their inferred contracts diverge.
import { dominantType, knownTypes, isNullable, isExpected, enumCandidate, presenceRatio, objectCount } from "./inference.js";
import { MAP_KEY } from "./shape.js";

const ENV_TOKEN = /^(dev|develop|development|stg|stag|staging|qa|uat|test|preprod|prod|production|sandbox)\d*$/i;

// "api.staging.acme.com" and "api.acme.com" play the same role in two
// environments; "api.acme.com" and "cdn.acme.com" do not.
export function hostRole(host) {
  return String(host || "").split(".")
    .map((label) => label.split("-").filter((t) => !ENV_TOKEN.test(t)).join("-"))
    .filter(Boolean).join(".");
}

// Key that lets the same endpoint match across environments.
export function matchKey(rec) {
  const at = rec.host ? `${hostRole(rec.host)}|` : "";
  if (rec.kind === "graphql") return `gql|${at}${rec.op || rec.label}|${rec.statusClass}`;
  if (rec.kind === "websocket" || rec.kind === "grpc") return `${rec.kind}|${at}${rec.op || rec.label}|${rec.statusClass}`;
  return `${rec.method}|${at}${rec.path}${rec.query ? `?${rec.query}` : ""}|${rec.statusClass}`;
}

/**
 * Compare two schemas; returns an array of field-level divergences.
 *
 * @param {any} a
 * @param {any} b
 * @param {object} [opts]
 * @param {boolean} [opts.reference]  `a` is a REFERENCE contract (an imported spec
 *   or a pinned baseline) rather than a peer environment. This makes the
 *   comparison directional in the one place direction matters: an observed enum
 *   that is a strict SUBSET of the declared one is conformant, not a divergence
 *   — traffic simply hasn't exercised every allowed value yet. Between two peer
 *   environments the same difference is worth showing.
 */
export function diffSchemas(a, b, opts = {}) {
  const out = [];
  walk(a?.root, b?.root, "$", out, opts);
  return out;
}

// A node whose only observed value was `null` (or which was never populated)
// has no dominant type to compare — `dominantType()` reports "unknown". Calling
// that a type mismatch against a declared `string` is a false positive: it is
// absence of evidence, not evidence of conflict.
const comparable = (t) => t !== "unknown";
const pct = (node, parentSeen) => Math.round(presenceRatio(node, parentSeen) * 100);

const own = (obj, k) => (obj && Object.hasOwn(obj, k) ? obj[k] : undefined);

// Do two fields disagree on type? A field may legitimately hold several types,
// and against a reference contract an integer satisfies a declared `number`.
function typesDiffer(a, b, opts) {
  const ka = knownTypes(a), kb = knownTypes(b);
  if (!comparable(dominantType(a)) || !comparable(dominantType(b))) return false;
  const allows = (set, t) => set.includes(t) || (t === "integer" && set.includes("number"));
  if (opts.reference) return !kb.every((t) => allows(ka, t));
  return !ka.includes(dominantType(b)) || !kb.includes(dominantType(a));
}

function compareField(a, b, path, seenA, seenB, out, opts) {
  // A field that was reliably present and now shows up only occasionally is a
  // contract change even though the key still exists in the schema. Without
  // this, a field that quietly became optional is invisible to a schema-level
  // diff — it never becomes `only_in_a`, because the accumulated node keeps
  // the child forever once it has seen it even once.
  if (isExpected(a, seenA) && !isExpected(b, seenB)) {
    out.push({ path, kind: "presence",
      a: `${pct(a, seenA)}% of responses`, b: `${pct(b, seenB)}% of responses` });
  }
  if (typesDiffer(a, b, opts)) {
    out.push({ path, kind: "type_mismatch", a: knownTypes(a).join(" | "), b: knownTypes(b).join(" | ") });
    return;
  }
  const na = isNullable(a), nb = isNullable(b);
  // Never having seen the null a contract allows is not a violation of it.
  if (na !== nb && !(opts.reference && na)) {
    out.push({ path, kind: "nullability", a: na ? "nullable" : "non-null", b: nb ? "nullable" : "non-null" });
  }
  const ea = enumCandidate(a), eb = enumCandidate(b);
  if (!ea || !eb) return;
  const onlyA = ea.filter((v) => !eb.includes(v)), onlyB = eb.filter((v) => !ea.includes(v));
  if (opts.reference ? onlyB.length : onlyA.length || onlyB.length) {
    out.push({ path, kind: "enum_diff", a: `{${ea.join(",")}}`, b: `{${eb.join(",")}}`,
      ...(onlyB.length ? { unexpected: onlyB } : {}) });
  }
}

function walk(na, nb, path, out, opts) {
  const ca = na?.children || {}, cb = nb?.children || {};
  const seenA = objectCount(na), seenB = objectCount(nb);
  const map = own(ca, MAP_KEY);           // a dictionary allows any key
  for (const k of new Set([...Object.keys(ca), ...Object.keys(cb)])) {
    const a = own(ca, k), b = own(cb, k), p = `${path}.${k}`;
    if (!b) {
      if (k !== MAP_KEY && isExpected(a, seenA)) out.push({ path: p, kind: "only_in_a", a: dominantType(a), b: "(absent)" });
    } else if (!a) {
      if (!map && isExpected(b, seenB)) out.push({ path: p, kind: "only_in_b", a: "(absent)", b: dominantType(b) });
    } else {
      compareField(a, b, p, seenA, seenB, out, opts);
      walk(a, b, p, out, opts);
    }
  }
  if (na?.element && nb?.element) {
    const p = `${path}[]`;
    // Empty arrays carry no element, so presence is not comparable here.
    compareField(na.element, nb.element, p, 0, 0, out, opts);
    walk(na.element, nb.element, p, out, opts);
  }
}

// Diff two sets of signature records (one env each). Returns matched endpoints
// with divergences + endpoints present in only one environment.
export function diffEnvironments(recsA, recsB) {
  const idxA = new Map(recsA.map((r) => [matchKey(r), r]));
  const idxB = new Map(recsB.map((r) => [matchKey(r), r]));
  const matched = [], onlyA = [], onlyB = [];
  for (const [key, a] of idxA) {
    const b = idxB.get(key);
    if (!b) { onlyA.push({ key, label: a.label }); continue; }
    const divergences = diffSchemas(a.schema, b.schema);
    if (divergences.length) matched.push({ key, label: a.label, divergences });
  }
  for (const [key, b] of idxB) if (!idxA.has(key)) onlyB.push({ key, label: b.label });
  return { matched, onlyA, onlyB };
}
