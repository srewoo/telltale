// @vitest-environment node
import { describe, it, expect } from "vitest";
import { schemaToJSON, schemaFromJSON, cloneSchema, recordToJSON, recordFromJSON } from "../../extension/src/lib/serialize.js";
import { observe } from "../../extension/src/lib/inference.js";
import { buildShape } from "../../extension/src/lib/shape.js";
import { schemaFromRepeated } from "../helpers/fixtures.js";

const sample = { id: 1, name: "a", tags: ["x"], nested: { deep: { v: true } } };

describe("schema JSON round-trip", () => {
  it("should preserve distinctValues as a real Set through JSON", () => {
    const schema = schemaFromRepeated(sample, 5);
    const json = JSON.parse(JSON.stringify(schemaToJSON(schema)));
    const back = schemaFromJSON(json);
    expect(back.root.distinctValues).toBeInstanceOf(Set);
    expect(back.root.children.name.distinctValues).toBeInstanceOf(Set);
    expect([...back.root.children.name.distinctValues]).toEqual(["a"]);
  });

  it("should revive nested + array-element nodes", () => {
    const schema = schemaFromRepeated(sample, 3);
    const back = schemaFromJSON(JSON.parse(JSON.stringify(schemaToJSON(schema))));
    expect(back.root.children.nested.children.deep.children.v.distinctValues).toBeInstanceOf(Set);
    expect(back.root.children.tags.element.distinctValues).toBeInstanceOf(Set);
  });

  it("a revived schema should keep accumulating without throwing", () => {
    // This is the bug the module exists to prevent: a plain JSON.parse leaves
    // distinctValues undefined and the next observation throws on .add().
    const schema = schemaFromRepeated(sample, 3);
    const back = schemaFromJSON(JSON.parse(JSON.stringify(schemaToJSON(schema))));
    expect(() => observe(back, buildShape({ ...sample, id: 9 }, 0), 1)).not.toThrow();
    expect(back.observations).toBe(4);
  });

  it("should tolerate a payload with no $distinct key at all", () => {
    const back = schemaFromJSON({ observations: 1, root: { types: { object: 1 }, seen: 1, children: {} } });
    expect(back.root.distinctValues).toBeInstanceOf(Set);
  });

  it("should handle null schemas", () => {
    expect(schemaToJSON(null)).toBeNull();
    expect(schemaFromJSON(null)).toBeNull();
    expect(cloneSchema(null)).toBeNull();
  });
});

describe("cloneSchema", () => {
  it("should produce an independent copy (mutating the clone can't touch the source)", () => {
    const schema = schemaFromRepeated(sample, 12);
    const copy = cloneSchema(schema);
    copy.root.children.id.seen = 999;
    copy.root.children.name.distinctValues.add("mutant");
    expect(schema.root.children.id.seen).toBe(12);
    expect(schema.root.children.name.distinctValues.has("mutant")).toBe(false);
  });

  it("should keep Sets as Sets", () => {
    const copy = cloneSchema(schemaFromRepeated(sample, 4));
    expect(copy.root.distinctValues).toBeInstanceOf(Set);
  });

  it("should survive a missing structuredClone", async () => {
    const orig = globalThis.structuredClone;
    // eslint-disable-next-line no-global-assign
    globalThis.structuredClone = undefined;
    try {
      const copy = cloneSchema(schemaFromRepeated(sample, 3));
      expect(copy.root.children.id.distinctValues).toBeInstanceOf(Set);
    } finally { globalThis.structuredClone = orig; }
  });
});

describe("record round-trip", () => {
  it("should carry both response and request schemas", () => {
    const rec = { id: "x", schema: schemaFromRepeated(sample, 3), reqSchema: schemaFromRepeated({ q: "s" }, 3) };
    const back = recordFromJSON(JSON.parse(JSON.stringify(recordToJSON(rec))));
    expect(back.schema.root.distinctValues).toBeInstanceOf(Set);
    expect(back.reqSchema.root.children.q.distinctValues).toBeInstanceOf(Set);
  });

  it("should tolerate a record with no request schema", () => {
    const back = recordFromJSON(recordToJSON({ id: "x", schema: schemaFromRepeated(sample, 2) }));
    expect(back.reqSchema).toBeNull();
  });
});
