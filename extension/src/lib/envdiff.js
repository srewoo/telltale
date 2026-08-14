// Telltale — cross-environment contract diff (F13). Given two accumulated
// schemas for the same endpoint signature in different environments, report
// where their inferred contracts diverge.
import { dominantType, isNullable, isExpected, enumCandidate, presenceRatio } from "./inference.js";

// Host-agnostic key so the same endpoint matches across environments.
export function matchKey(rec) {
  if (rec.kind === "graphql") return `gql|${rec.label}|${rec.statusClass}`;
  return `${rec.method}|${rec.path}|${rec.statusClass}`;
}

/**
 * Compare two schemas; returns an array of field-level divergences.
 *
 * @param {object} opts
 * @param {boolean} opts.reference  `a` is a REFERENCE contract (an imported spec
 *   or a pinned baseline) rather than a peer environment. This makes the
 *   comparison directional in the one place direction matters: an observed enum
 *   that is a strict SUBSET of the declared one is conformant, not a divergence
 *   — traffic simply hasn't exercised every allowed value yet. Between two peer
 *   environments the same difference is worth showing.
 */
export function diffSchemas(a, b, opts = {}) {
  const out = [];
  walk(a?.root, b?.root, "$", a?.root?.seen || 0, b?.root?.seen || 0, out, opts);
  return out;
}

// A node whose only observed value was `null` (or which was never populated)
// has no dominant type to compare — `dominantType()` reports "unknown". Calling
// that a type mismatch against a declared `string` is a false positive: it is
// absence of evidence, not evidence of conflict.
const comparable = (t) => t !== "unknown";
const pct = (node, parentSeen) => Math.round(presenceRatio(node, parentSeen) * 100);

function walk(na, nb, path, seenA, seenB, out, opts) {
  const ca = na?.children || {}, cb = nb?.children || {};
  const keys = new Set([...Object.keys(ca), ...Object.keys(cb)]);
  for (const k of keys) {
    const a = ca[k], b = cb[k], p = `${path}.${k}`;
    if (a && !b) {
      if (isExpected(a, seenA)) out.push({ path: p, kind: "only_in_a", a: dominantType(a), b: "(absent)" });
      continue;
    }
    if (b && !a) {
      if (isExpected(b, seenB)) out.push({ path: p, kind: "only_in_b", a: "(absent)", b: dominantType(b) });
      continue;
    }
    // A field that was reliably present and now shows up only occasionally is a
    // contract change even though the key still exists in the schema. Without
    // this, a field that quietly became optional is invisible to a schema-level
    // diff — it never becomes `only_in_a`, because the accumulated node keeps
    // the child forever once it has seen it even once.
    if (isExpected(a, seenA) && !isExpected(b, seenB)) {
      out.push({ path: p, kind: "presence",
        a: `${pct(a, seenA)}% of responses`, b: `${pct(b, seenB)}% of responses` });
    }

    const ta = dominantType(a), tb = dominantType(b);
    if (ta !== tb && comparable(ta) && comparable(tb)) {
      out.push({ path: p, kind: "type_mismatch", a: ta, b: tb });
    } else {
      if (isNullable(a) !== isNullable(b))
        out.push({ path: p, kind: "nullability", a: isNullable(a) ? "nullable" : "non-null", b: isNullable(b) ? "nullable" : "non-null" });
      const ea = enumCandidate(a), eb = enumCandidate(b);
      if (ea && eb) {
        const onlyA = ea.filter((v) => !eb.includes(v)), onlyB = eb.filter((v) => !ea.includes(v));
        const diverges = opts.reference ? onlyB.length > 0 : (onlyA.length || onlyB.length);
        if (diverges)
          out.push({ path: p, kind: "enum_diff", a: `{${ea.join(",")}}`, b: `{${eb.join(",")}}`,
            ...(onlyB.length ? { unexpected: onlyB } : {}) });
      }
    }
    // recurse objects / array elements
    if (a.children || b.children) walk(a, b, p, a.seen, b.seen, out, opts);
    if (a.element || b.element) walk({ children: { "[]": a.element }, seen: a.seen },
      { children: { "[]": b.element }, seen: b.seen }, p, a.seen, b.seen, out, opts);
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
