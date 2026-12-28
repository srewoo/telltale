// Telltale — drift detection + taxonomy (6.4), gated by confidence (6.3) and
// volatile suppression (6.5). Compares a single-sample shape against the
// ACCUMULATED schema captured so far (call before merging the new sample).
import {
  CONF, isExpected, dominantType, knownTypes, enumCandidate, enumFingerprints, presenceRatio, objectCount,
} from "./inference.js";
import { MAP_KEY, sampleValues, magnitudeOf } from "./shape.js";

export const SEVERITY = { high: "high", medium: "medium", low: "low" };
const RANGE_JUMP = 2;   // orders of magnitude; dollars -> cents is exactly 2

const own = (obj, k) => (obj && Object.hasOwn(obj, k) ? obj[k] : undefined);
const pct = (node, parentSeen) => Math.round(presenceRatio(node, parentSeen) * 100);

// Walk expected schema vs observed sample, collecting drift events.
// conf may be a per-endpoint threshold override; defaults to global CONF.
export function detectDrift(schema, sample, conf = CONF) {
  const events = [];
  if (!schema || !schema.root || !sample) return events;
  const c = { ...CONF, ...conf };
  checkLeaf(schema.root, sample, "$", schema.root.seen, events, c);
  walk(schema.root, sample, "$", events, c);
  return events;
}

// Non-null types present in one sample, integers told apart from floats.
function typesOf(sample) {
  if (sample.type === "union") return sample.of.filter((t) => t !== "null");
  if (sample.type === "null") return [];
  if (sample.type === "number") return [sample.int ? "integer" : "number"];
  return [sample.type];
}
const isNumeric = (t) => t === "integer" || t === "number";
const compatible = (a, b) => a === b || (isNumeric(a) && isNumeric(b));

function walk(acc, sample, path, events, conf) {
  if (!acc || !sample) return;
  if (acc.element && sample.element) {
    checkLeaf(acc.element, sample.element, `${path}[]`, acc.seen, events, conf);
    walk(acc.element, sample.element, `${path}[]`, events, conf);
  }
  // When the parent is null or changed type, that is the finding; repeating it
  // for every child would bury it.
  if (sample.type !== "object" || sample.capped) return;
  const base = objectCount(acc);
  for (const key of Object.keys(acc.children || {})) {
    if (key === MAP_KEY && !own(sample.children, key)) continue;   // an empty dictionary is fine
    const child = acc.children[key];
    const childPath = `${path}.${key}`;
    const childSample = own(sample.children, key);
    checkPresence(child, childSample, childPath, base, events, conf);
    if (!childSample) continue;
    checkLeaf(child, childSample, childPath, base, events, conf);
    walk(child, childSample, childPath, events, conf);
  }
}

const suppressed = (acc) => acc.ephemeral === true || acc.volatileOverride === "volatile";

function checkPresence(acc, sample, path, parentSeen, events, conf) {
  if (suppressed(acc) || !isExpected(acc, parentSeen, conf)) return;
  const event = { type: "field_disappeared", path, confidence: pct(acc, parentSeen),
    seen: acc.seen, before: dominantType(acc) };
  if (!sample) events.push({ ...event, severity: SEVERITY.high, after: "(absent)" });
  else if (sample.partial && !acc.partialCount) {
    events.push({ ...event, severity: SEVERITY.medium, after: "(absent in some items)" });
  }
}

function checkLeaf(acc, sample, path, parentSeen, events, conf) {
  if (suppressed(acc)) return;
  const known = knownTypes(acc);
  const found = typesOf(sample);
  const base = { path, confidence: pct(acc, parentSeen), seen: acc.seen };

  const surprising = found.filter((t) => !known.some((k) => compatible(k, t)));
  if (known.length && surprising.length) {
    if (acc.seen >= conf.settleObs) {
      events.push({ ...base, type: "type_changed", severity: SEVERITY.high,
        before: known.join(" | "), after: found.join(" | ") });
    }
    return;
  }
  const hasNull = sample.type === "null" || sample.nullable === true;
  if (hasNull && acc.nullCount === 0 && isExpected(acc, parentSeen, conf)) {
    events.push({ ...base, type: "first_null", severity: SEVERITY.medium,
      before: `${dominantType(acc)} (non-null)`, after: sample.type === "null" ? "null" : "null (in some items)" });
    return;
  }
  if (!acc.volatile) checkEnum(acc, sample, base, events, conf);
  checkRange(acc, sample, base, events, conf);
}

function checkEnum(acc, sample, base, events, conf) {
  const event = { ...base, type: "new_enum_value", severity: SEVERITY.low, confidence: 100 };
  const values = enumCandidate(acc, conf);
  if (values) {
    const fresh = sampleValues(sample).map(String).filter((v) => !values.includes(v));
    if (fresh.length) events.push({ ...event, before: `enum {${values.join(", ")}}`, after: fresh.join(", ") });
    return;
  }
  const prints = enumFingerprints(acc, conf);
  if (prints && sample.hs?.some((h) => !prints.includes(h))) {
    events.push({ ...event, before: `${prints.length} known value${prints.length === 1 ? "" : "s"}`,
      after: "a value never seen before" });
  }
}

function checkRange(acc, sample, base, events, conf) {
  if (acc.idLike || !acc.mag || acc.mag.n < conf.rangeMinObs) return;
  const m = magnitudeOf(sample);
  if (!m) return;
  if (m.hi >= acc.mag.hi + RANGE_JUMP) {
    // Decimals that became much larger whole numbers are the signature of a
    // unit change (19.99 dollars -> 1999 cents).
    const unitChange = acc.floatCount > 0 && sample.int;
    events.push({ ...base, type: "value_range", severity: unitChange ? SEVERITY.medium : SEVERITY.low,
      before: `below 10^${acc.mag.hi + 1}`, after: `about 10^${m.hi}` });
  } else if (m.neg && !acc.mag.neg) {
    events.push({ ...base, type: "value_range", severity: SEVERITY.low, before: "never negative", after: "negative" });
  }
}

// New field never seen in the schema (additive, info) — detected by diffing the
// sample's keys against the accumulated object.
export function detectNewFields(schema, sample, conf = CONF) {
  const events = [];
  if (!schema || !schema.root) return events;
  walkNew(schema.root, sample, "$", events, { ...CONF, ...conf });
  return events;
}
function walkNew(acc, sample, path, events, conf) {
  if (!acc || !sample) return;
  if (acc.element && sample.element) walkNew(acc.element, sample.element, `${path}[]`, events, conf);
  if (sample.type !== "object" || acc.capped || own(acc.children, MAP_KEY)) return;
  for (const key of Object.keys(sample.children || {})) {
    const childPath = `${path}.${key}`;
    const child = own(acc.children, key);
    if (child) walkNew(child, sample.children[key], childPath, events, conf);
    // Everything is new on an endpoint seen once or twice.
    else if (objectCount(acc) >= conf.settleObs) {
      events.push({ type: "new_field", severity: SEVERITY.low, path: childPath,
        confidence: 0, seen: 0, before: "(absent)", after: typesOf(sample.children[key]).join(" | ") || "null" });
    }
  }
}
