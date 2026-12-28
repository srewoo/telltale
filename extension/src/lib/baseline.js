// Telltale — pinned baselines (F14).
//
// The learned schema absorbs every observation, which means that after a
// breaking deploy the broken shape eventually BECOMES the contract. A baseline
// is an immutable snapshot of an approved contract: it never absorbs anything,
// so drift against it keeps firing until a human either fixes the API or
// re-pins. Baselines come from two places — "pin what we've learned" and
// "import the team's OpenAPI spec" (see lib/spec.js).
import { detectDrift, detectNewFields } from "./drift.js";
import { CONF } from "./inference.js";
import { diffSchemas } from "./envdiff.js";
import { cloneSchema } from "./serialize.js";

export const SOURCE = { pinned: "pinned", spec: "spec" };

// Snapshot a signature record's current contract as an immutable baseline.
export function makeBaseline(rec, source = SOURCE.pinned, ts = 0, extra = {}) {
  return {
    id: rec.id,
    origin: rec.origin,
    label: rec.label,
    source,
    ts,
    observations: rec.schema?.observations || 0,
    schema: cloneSchema(rec.schema),
    reqSchema: cloneSchema(rec.reqSchema),
    ...extra,
  };
}

// Drift of a single live sample against the approved contract. Same taxonomy as
// learned-schema drift, tagged `vs: "baseline"` so the UI can say which contract
// was violated. Severity is raised one notch for additive changes: an
// undeclared field is noise against a self-learned schema but a real conformance
// finding against an approved one.
export function driftVsBaseline(baseline, sample, conf) {
  if (!baseline?.schema || !sample) return [];
  // Pinning is explicit approval, so a contract approved from a handful of
  // samples is enforced as it stands rather than waiting for more evidence.
  const approved = baseline.schema.observations || CONF.minObs;
  const c = { ...CONF, ...conf, settleObs: 1, minObs: Math.min(conf?.minObs ?? CONF.minObs, approved) };
  const events = [
    ...detectDrift(baseline.schema, sample, c),
    ...detectNewFields(baseline.schema, sample, c).map((e) =>
      ({ ...e, severity: baseline.source === SOURCE.spec ? "medium" : e.severity })),
  ];
  return events.map((e) => ({ ...e, vs: "baseline", baselineSource: baseline.source }));
}

// Has the learned schema moved away from the approved one? This is the
// "how far have we drifted since we approved this" report, independent of any
// single response.
export function baselineDivergences(baseline, rec) {
  if (!baseline?.schema || !rec?.schema) return [];
  return diffSchemas(baseline.schema, rec.schema, { reference: true }).map((d) => ({
    ...d,
    baseline: d.a,
    current: d.b,
    kind: REMAP[d.kind] || d.kind,
  }));
}

const REMAP = {
  only_in_a: "missing_vs_baseline",    // was in the approved contract, gone now
  only_in_b: "added_since_baseline",   // appeared after approval
  presence: "no_longer_reliable",      // still sent, but no longer dependably
};
