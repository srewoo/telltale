// Telltale — cross-environment contract diff (F13). Given two accumulated
// schemas for the same endpoint signature in different environments, report
// where their inferred contracts diverge.
import { dominantType, isNullable, isExpected, enumCandidate } from "./inference.js";

// Host-agnostic key so the same endpoint matches across environments.
export function matchKey(rec) {
  if (rec.kind === "graphql") return `gql|${rec.label}|${rec.statusClass}`;
  return `${rec.method}|${rec.path}|${rec.statusClass}`;
}

// Compare two schemas; returns an array of field-level divergences.
export function diffSchemas(a, b) {
  const out = [];
  walk(a?.root, b?.root, "$", a?.root?.seen || 0, b?.root?.seen || 0, out);
  return out;
}

function walk(na, nb, path, seenA, seenB, out) {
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
    const ta = dominantType(a), tb = dominantType(b);
    if (ta !== tb) out.push({ path: p, kind: "type_mismatch", a: ta, b: tb });
    else {
      if (isNullable(a) !== isNullable(b))
        out.push({ path: p, kind: "nullability", a: isNullable(a) ? "nullable" : "non-null", b: isNullable(b) ? "nullable" : "non-null" });
      const ea = enumCandidate(a), eb = enumCandidate(b);
      if (ea && eb) {
        const onlyA = ea.filter((v) => !eb.includes(v)), onlyB = eb.filter((v) => !ea.includes(v));
        if (onlyA.length || onlyB.length)
          out.push({ path: p, kind: "enum_diff", a: `{${ea.join(",")}}`, b: `{${eb.join(",")}}` });
      }
    }
    // recurse objects / array elements
    if (a.children || b.children) walk(a, b, p, a.seen, b.seen, out);
    if (a.element || b.element) walk({ children: { "[]": a.element }, seen: a.seen },
      { children: { "[]": b.element }, seen: b.seen }, p, a.seen, b.seen, out);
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
