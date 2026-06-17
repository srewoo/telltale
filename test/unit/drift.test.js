import { describe, it, expect } from "vitest";
import { detectDrift, detectNewFields, SEVERITY } from "../../extension/src/lib/drift.js";
import { buildShape } from "../../extension/src/lib/shape.js";
import { schemaFromRepeated, schemaFromSamples, learnedUserSchema } from "../helpers/fixtures.js";

const sample = (v) => buildShape(v, 0);
const types = (events) => events.map((e) => e.type);

describe("detectDrift — field disappearance", () => {
  it("should alert when a stable (expected) field disappears", () => {
    const schema = schemaFromRepeated({ id: 1, name: "x" }, 12);
    const events = detectDrift(schema, sample({ id: 1 }));
    const e = events.find((x) => x.type === "field_disappeared");
    expect(e).toBeDefined();
    expect(e.severity).toBe(SEVERITY.high);
    expect(e.path).toBe("$.name");
    expect(e.before).toBe("string");
    expect(e.after).toBe("(absent)");
  });

  it("should NOT alert when an optional (emerging) field is absent", () => {
    const schema = schemaFromSamples(
      Array.from({ length: 12 }, (_, i) => (i < 3 ? { id: 1, opt: 2 } : { id: 1 })),
    );
    const events = detectDrift(schema, sample({ id: 1 }));
    expect(types(events)).not.toContain("field_disappeared");
  });

  it("should NOT alert on a disappeared volatile field", () => {
    const schema = schemaFromRepeated({ id: 1, requestId: "abc" }, 12);
    expect(schema.root.children.requestId.volatile).toBe(true);
    const events = detectDrift(schema, sample({ id: 1 }));
    expect(types(events)).not.toContain("field_disappeared");
  });
});

describe("detectDrift — type changes", () => {
  it("should alert high on a stable int → string change", () => {
    const schema = schemaFromRepeated({ id: 1 }, 12);
    const e = detectDrift(schema, sample({ id: "now-a-string" })).find((x) => x.type === "type_changed");
    expect(e).toBeDefined();
    expect(e.severity).toBe(SEVERITY.high);
    expect(e.before).toBe("integer");
    expect(e.after).toBe("string");
  });

  it("should alert on object → array change", () => {
    const schema = schemaFromRepeated({ data: { a: 1 } }, 12);
    const e = detectDrift(schema, sample({ data: [1, 2] })).find((x) => x.type === "type_changed");
    expect(e).toBeDefined();
  });

  it("should NOT alert on int/float fuzz (integer ↔ number)", () => {
    const schema = schemaFromRepeated({ price: 10 }, 12);
    const events = detectDrift(schema, sample({ price: 10.5 }));
    expect(types(events)).not.toContain("type_changed");
  });
});

describe("detectDrift — first null", () => {
  it("should alert medium on a first-ever null for a non-nullable expected field", () => {
    const schema = schemaFromRepeated({ name: "x" }, 12);
    const e = detectDrift(schema, sample({ name: null })).find((x) => x.type === "first_null");
    expect(e).toBeDefined();
    expect(e.severity).toBe(SEVERITY.medium);
    expect(e.after).toBe("null");
  });

  it("should NOT alert null when the field has been null before", () => {
    const schema = schemaFromSamples([
      ...Array.from({ length: 11 }, () => ({ name: "x" })),
      { name: null },
    ]);
    const events = detectDrift(schema, sample({ name: null }));
    expect(types(events)).not.toContain("first_null");
  });
});

describe("detectDrift — enum drift", () => {
  it("should alert low on a never-seen enum value", () => {
    const schema = schemaFromSamples(
      Array.from({ length: 12 }, (_, i) => ({ role: ["admin", "member"][i % 2] })),
    );
    const e = detectDrift(schema, sample({ role: "superuser" })).find((x) => x.type === "new_enum_value");
    expect(e).toBeDefined();
    expect(e.severity).toBe(SEVERITY.low);
    expect(e.after).toBe("superuser");
  });

  it("should NOT alert for a known enum value", () => {
    const schema = schemaFromSamples(
      Array.from({ length: 12 }, (_, i) => ({ role: ["admin", "member"][i % 2] })),
    );
    const events = detectDrift(schema, sample({ role: "admin" }));
    expect(types(events)).not.toContain("new_enum_value");
  });
});

describe("detectDrift — guards & volatile suppression", () => {
  it("should never alert on a timestamp that changes every request", () => {
    const schema = schemaFromSamples(
      Array.from({ length: 12 }, (_, i) => ({ updated_at: `2024-01-${10 + i}T00:00:00Z` })),
    );
    const events = detectDrift(schema, sample({ updated_at: "2024-02-01T00:00:00Z" }));
    expect(events).toHaveLength(0);
  });

  it("should return [] for empty schema or sample", () => {
    expect(detectDrift(null, sample({ a: 1 }))).toEqual([]);
    expect(detectDrift({ root: null }, sample({ a: 1 }))).toEqual([]);
    expect(detectDrift(learnedUserSchema(), null)).toEqual([]);
  });

  it("should detect drift inside array element schemas", () => {
    const schema = schemaFromRepeated({ items: [{ id: 1 }] }, 12);
    const e = detectDrift(schema, sample({ items: [{ id: "str" }] })).find((x) => x.type === "type_changed");
    expect(e).toBeDefined();
    expect(e.path).toBe("$.items[].id");
  });
});

describe("detectNewFields", () => {
  it("should report an additive new field as low/info", () => {
    const schema = schemaFromRepeated({ id: 1 }, 5);
    const e = detectNewFields(schema, sample({ id: 1, brandNew: "x" }))[0];
    expect(e.type).toBe("new_field");
    expect(e.severity).toBe(SEVERITY.low);
    expect(e.path).toBe("$.brandNew");
    expect(e.after).toBe("string");
  });

  it("should recurse into nested objects for new fields", () => {
    const schema = schemaFromRepeated({ a: { b: 1 } }, 5);
    const events = detectNewFields(schema, sample({ a: { b: 1, c: 2 } }));
    expect(events.map((e) => e.path)).toContain("$.a.c");
  });

  it("should return [] when nothing is new", () => {
    const schema = schemaFromRepeated({ id: 1 }, 5);
    expect(detectNewFields(schema, sample({ id: 1 }))).toEqual([]);
  });

  it("should guard empty input", () => {
    expect(detectNewFields(null, sample({}))).toEqual([]);
  });
});
