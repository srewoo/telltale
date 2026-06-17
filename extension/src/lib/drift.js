// Telltale — drift detection + taxonomy (6.4), gated by confidence (6.3) and
// volatile suppression (6.5). Compares a single-sample shape against the
// ACCUMULATED schema captured so far (call before merging the new sample).
import { isExpected, dominantType, enumCandidate, presenceRatio } from "./inference.js";

export const SEVERITY = { high: "high", medium: "medium", low: "low" };

// Walk expected schema vs observed sample, collecting drift events.
// conf may be a per-endpoint threshold override; defaults to global CONF.
export function detectDrift(schema, sample, conf) {
  const events = [];
  if (!schema || !schema.root || !sample) return events;
  walk(schema.root, sample, "$", schema.root.seen, events, conf);
  return events;
}

function typeOf(sampleNode) {
  if (!sampleNode) return null;
  if (sampleNode.type === "number") return sampleNode.int ? "integer" : "number";
  return sampleNode.type;
}

function walk(accNode, sampleNode, path, parentSeen, events, conf) {
  if (!accNode) return;

  // Recurse into array element shapes.
  if (accNode.element && sampleNode && sampleNode.element) {
    checkLeaf(accNode.element, sampleNode.element, `${path}[]`, accNode.seen, events, conf);
    walk(accNode.element, sampleNode.element, `${path}[]`, accNode.seen, events, conf);
  }

  // Object: compare expected children against what's present now.
  const hasChildren = accNode.children && Object.keys(accNode.children).length;
  if (!hasChildren) return;
  const present = sampleNode && sampleNode.type === "object" ? sampleNode.children || {} : {};
  for (const key of Object.keys(accNode.children)) {
    const child = accNode.children[key];
    const childPath = `${path}.${key}`;
    const childSample = present[key];

    if (childSample === undefined) {
      // field absent in this response
      if (isExpected(child, accNode.seen, conf) && !child.volatile) {
        events.push({
          type: "field_disappeared", severity: SEVERITY.high, path: childPath,
          confidence: Math.round(presenceRatio(child, accNode.seen) * 100),
          seen: child.seen, before: dominantType(child), after: "(absent)",
        });
      }
      continue;
    }
    checkLeaf(child, childSample, childPath, accNode.seen, events, conf);
    walk(child, childSample, childPath, accNode.seen, events, conf);
  }
}

function checkLeaf(accNode, sampleNode, path, parentSeen, events, conf) {
  if (accNode.volatile) return; // suppress volatile fields entirely
  const expected = isExpected(accNode, parentSeen, conf);
  const accType = dominantType(accNode);
  const sampType = typeOf(sampleNode);

  // Type drift on a stable field — high signal even early, but only when the
  // field already has a clear dominant type and the new type differs.
  if (sampType && sampType !== "null" && accType !== "unknown" && sampType !== accType) {
    // tolerate integer/number coexistence handled by dominantType; flag real changes
    const numFuzz = (accType === "integer" && sampType === "number") ||
                    (accType === "number" && sampType === "integer");
    if (!numFuzz) {
      events.push({
        type: "type_changed", severity: SEVERITY.high, path,
        confidence: Math.round(presenceRatio(accNode, parentSeen) * 100),
        seen: accNode.seen, before: accType, after: sampType,
      });
      return;
    }
  }

  // First-ever null on a field never previously null.
  if (sampType === "null" && accNode.nullCount === 0 && expected) {
    events.push({
      type: "first_null", severity: SEVERITY.medium, path,
      confidence: Math.round(presenceRatio(accNode, parentSeen) * 100),
      seen: accNode.seen, before: accType + " (non-null)", after: "null",
    });
    return;
  }

  // New enum value never seen before — gated by enum stability + sample count.
  const en = enumCandidate(accNode, conf);
  if (en && "v" in sampleNode) {
    const val = String(sampleNode.v);
    if (!en.includes(val)) {
      events.push({
        type: "new_enum_value", severity: SEVERITY.low, path,
        confidence: 100, seen: accNode.seen,
        before: `enum {${en.join(", ")}}`, after: val,
      });
    }
  }
}

// New field never seen in the schema (additive, info) — detected by diffing the
// sample's keys against the accumulated object.
export function detectNewFields(schema, sample) {
  const events = [];
  if (!schema || !schema.root) return events;
  walkNew(schema.root, sample, "$", events);
  return events;
}
function walkNew(accNode, sampleNode, path, events) {
  if (!accNode || !sampleNode || sampleNode.type !== "object") return;
  const accChildren = accNode.children || {};
  for (const key of Object.keys(sampleNode.children || {})) {
    const childPath = `${path}.${key}`;
    if (!(key in accChildren)) {
      events.push({ type: "new_field", severity: SEVERITY.low, path: childPath,
        confidence: 0, seen: 0, before: "(absent)", after: sampleNode.children[key].type });
    } else {
      walkNew(accChildren[key], sampleNode.children[key], childPath, events);
    }
  }
}
