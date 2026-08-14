// @vitest-environment node
import { describe, it, expect } from "vitest";
import { makeBaseline, driftVsBaseline, baselineDivergences, SOURCE } from "../../extension/src/lib/baseline.js";
import { observe } from "../../extension/src/lib/inference.js";
import { detectDrift } from "../../extension/src/lib/drift.js";
import { buildShape } from "../../extension/src/lib/shape.js";
import { schemaFromRepeated } from "../helpers/fixtures.js";

const GOOD = { id: 1, name: "Ada", active: true };
const rec = (schema, extra = {}) =>
  ({ id: "rest|h|GET|/u|2xx", origin: "https://h", label: "GET /u", schema, ...extra });

describe("makeBaseline", () => {
  it("should snapshot the schema and its observation count", () => {
    const b = makeBaseline(rec(schemaFromRepeated(GOOD, 20)), SOURCE.pinned, 555);
    expect(b.source).toBe("pinned");
    expect(b.ts).toBe(555);
    expect(b.observations).toBe(20);
    expect(b.schema.root.children.name.seen).toBe(20);
  });

  it("should be immune to later mutation of the live schema", () => {
    const schema = schemaFromRepeated(GOOD, 20);
    const b = makeBaseline(rec(schema), SOURCE.pinned, 1);
    // The live schema keeps absorbing a *broken* shape…
    for (let i = 0; i < 50; i++) observe(schema, buildShape({ id: 1, active: true }, 0), i);
    // …but the approved contract still says `name` was required.
    expect(b.schema.root.children.name.seen).toBe(20);
    expect(b.schema.root.seen).toBe(20);
  });

  it("should snapshot the request schema too", () => {
    const b = makeBaseline(rec(schemaFromRepeated(GOOD, 12), { reqSchema: schemaFromRepeated({ q: "x" }, 12) }));
    expect(b.reqSchema.root.children.q.seen).toBe(12);
  });

  it("should carry extra metadata (spec title, path template)", () => {
    const b = makeBaseline(rec(schemaFromRepeated(GOOD, 12)), SOURCE.spec, 9, { specTitle: "Orders API" });
    expect(b.specTitle).toBe("Orders API");
    expect(b.source).toBe("spec");
  });
});

describe("driftVsBaseline — the self-poisoning fix", () => {
  it("should keep reporting a disappeared field long after the learned schema absorbed it", () => {
    const schema = schemaFromRepeated(GOOD, 20);
    const baseline = makeBaseline(rec(schema), SOURCE.pinned, 1);
    const broken = buildShape({ id: 1, active: true }, 0);   // `name` gone

    // Simulate the breakage becoming the norm: 200 broken responses absorbed.
    for (let i = 0; i < 200; i++) observe(schema, buildShape({ id: 1, active: true }, 0), i);

    // The learned schema has made its peace with the break…
    const learned = detectDrift(schema, broken);
    expect(learned.find((e) => e.type === "field_disappeared" && e.path === "$.name")).toBeUndefined();

    // …the baseline has not, and never will.
    const vsBase = driftVsBaseline(baseline, broken);
    const gone = vsBase.find((e) => e.type === "field_disappeared" && e.path === "$.name");
    expect(gone).toBeDefined();
    expect(gone.severity).toBe("high");
    expect(gone.vs).toBe("baseline");
  });

  it("should tag every event with the baseline source", () => {
    const baseline = makeBaseline(rec(schemaFromRepeated(GOOD, 20)), SOURCE.spec, 1);
    const events = driftVsBaseline(baseline, buildShape({ id: "one", name: "Ada", active: true }, 0));
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.vs === "baseline" && e.baselineSource === "spec")).toBe(true);
  });

  it("should detect a type change against the approved contract", () => {
    const baseline = makeBaseline(rec(schemaFromRepeated(GOOD, 20)), SOURCE.pinned, 1);
    const e = driftVsBaseline(baseline, buildShape({ id: "1", name: "Ada", active: true }, 0))
      .find((x) => x.path === "$.id");
    expect(e).toMatchObject({ type: "type_changed", before: "integer", after: "string" });
  });

  it("should report an undeclared field, and rate it higher against a spec than a pin", () => {
    const pinned = makeBaseline(rec(schemaFromRepeated(GOOD, 20)), SOURCE.pinned, 1);
    const spec = makeBaseline(rec(schemaFromRepeated(GOOD, 20)), SOURCE.spec, 1);
    const shape = buildShape({ ...GOOD, surprise: 1 }, 0);
    const p = driftVsBaseline(pinned, shape).find((e) => e.type === "new_field");
    const s = driftVsBaseline(spec, shape).find((e) => e.type === "new_field");
    expect(p.severity).toBe("low");
    expect(s.severity).toBe("medium");   // undocumented field is a conformance finding
  });

  it("should return nothing for a conforming response", () => {
    const baseline = makeBaseline(rec(schemaFromRepeated(GOOD, 20)), SOURCE.pinned, 1);
    expect(driftVsBaseline(baseline, buildShape(GOOD, 0))).toEqual([]);
  });

  it("should be a no-op with no baseline or no sample", () => {
    expect(driftVsBaseline(null, buildShape(GOOD, 0))).toEqual([]);
    expect(driftVsBaseline({ schema: null }, buildShape(GOOD, 0))).toEqual([]);
    expect(driftVsBaseline(makeBaseline(rec(schemaFromRepeated(GOOD, 5))), null)).toEqual([]);
  });
});

describe("baselineDivergences — drift since approval", () => {
  it("should report a field that vanished from the learned schema", () => {
    const schema = schemaFromRepeated(GOOD, 20);
    const baseline = makeBaseline(rec(schema), SOURCE.pinned, 1);
    const now = schemaFromRepeated({ id: 1, active: true }, 20);
    const d = baselineDivergences(baseline, rec(now));
    expect(d.find((x) => x.path === "$.name")).toMatchObject({ kind: "missing_vs_baseline", baseline: "string", current: "(absent)" });
  });

  it("should report a field added since approval", () => {
    const baseline = makeBaseline(rec(schemaFromRepeated(GOOD, 20)), SOURCE.pinned, 1);
    const now = schemaFromRepeated({ ...GOOD, extra: 5 }, 20);
    expect(baselineDivergences(baseline, rec(now)).find((x) => x.path === "$.extra"))
      .toMatchObject({ kind: "added_since_baseline" });
  });

  it("should report a type mismatch with both sides labelled", () => {
    const baseline = makeBaseline(rec(schemaFromRepeated(GOOD, 20)), SOURCE.pinned, 1);
    const now = schemaFromRepeated({ ...GOOD, id: "1" }, 20);
    expect(baselineDivergences(baseline, rec(now)).find((x) => x.path === "$.id"))
      .toMatchObject({ kind: "type_mismatch", baseline: "integer", current: "string" });
  });

  it("should be empty when nothing has moved", () => {
    const baseline = makeBaseline(rec(schemaFromRepeated(GOOD, 20)), SOURCE.pinned, 1);
    expect(baselineDivergences(baseline, rec(schemaFromRepeated(GOOD, 20)))).toEqual([]);
  });

  it("should be safe with missing inputs", () => {
    expect(baselineDivergences(null, rec(schemaFromRepeated(GOOD, 3)))).toEqual([]);
    expect(baselineDivergences(makeBaseline(rec(schemaFromRepeated(GOOD, 3))), null)).toEqual([]);
  });
});
