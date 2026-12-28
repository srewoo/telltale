// False positives and misses that were real bugs. Each test is a realistic API
// behaviour that must (or must not) alert.
import { describe, it, expect } from "vitest";
import { buildShape, redactShape, fingerprint } from "../../extension/src/lib/shape.js";
import { observe, enumCandidate, DISTINCT_MAX } from "../../extension/src/lib/inference.js";
import { detectDrift, detectNewFields } from "../../extension/src/lib/drift.js";
import { diffSchemas } from "../../extension/src/lib/envdiff.js";
import { makeBaseline, driftVsBaseline } from "../../extension/src/lib/baseline.js";
import { toTypeScript, toZod, toJSONSchema } from "../../extension/src/lib/export.js";
import { schemaFromRepeated, schemaFromSamples } from "../helpers/fixtures.js";

const shape = (v) => buildShape(v);
const drift = (schema, v) => detectDrift(schema, shape(v));
const kinds = (schema, v) => drift(schema, v).map((e) => `${e.type} ${e.path}`);
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

describe("lists", () => {
  it("null in some items is a nullability finding, not a type change", () => {
    const s = schemaFromRepeated({ items: [{ note: "a" }, { note: "b" }] }, 20);
    const events = drift(s, { items: [{ note: "a" }, { note: null }] });
    expect(events).toMatchObject([{ type: "first_null", severity: "medium", path: "$.items[].note" }]);
  });

  it("known-nullable list fields stay silent in every mix", () => {
    const s = schemaFromSamples(times(20, (i) => ({ items: [{ note: "a" }, { note: i % 2 ? null : "b" }] })));
    for (const items of [[{ note: null }], [{ note: "a" }], [{ note: null }, { note: "b" }]]) expect(kinds(s, { items })).toEqual([]);
  });

  it("a field only some items carry is optional: absence is fine and exports say so", () => {
    const s = schemaFromRepeated({ items: [{ id: 1, discount: 5 }, { id: 2 }] }, 20);
    expect(kinds(s, { items: [{ id: 3 }] })).toEqual([]);
    expect(toTypeScript(s, "R")).toMatch(/discount\?: number/);
    expect(toTypeScript(s, "R")).toMatch(/id: number/);
  });

  it("a field every item had, now missing from some, is reported", () => {
    const s = schemaFromRepeated({ items: [{ id: 1 }, { id: 2 }] }, 20);
    expect(drift(s, { items: [{ id: 1 }, {}] })).toMatchObject([{ type: "field_disappeared", severity: "medium", after: "(absent in some items)" }]);
  });

  it("a mixed-type list is learned as mixed, and a third type still alerts", () => {
    const s = schemaFromRepeated({ v: [1, "two"] }, 20);
    expect(kinds(s, { v: ["x"] })).toEqual([]);
    expect(kinds(s, { v: [true] })).toEqual(["type_changed $.v[]"]);
    expect(toTypeScript(s, "R")).toMatch(/v: \(number \| .+\)\[\]/);
  });

  it("new fields inside list items are found", () => {
    const s = schemaFromRepeated({ items: [{ id: 1 }] }, 10);
    expect(detectNewFields(s, shape({ items: [{ id: 1, extra: 1 }] })).map((e) => e.path)).toEqual(["$.items[].extra"]);
  });
});

describe("types and presence", () => {
  it("a nullable object going null does not report each child as gone", () => {
    const s = schemaFromRepeated({ user: { id: 1, name: "a" } }, 20);
    expect(kinds(s, { user: null })).toEqual(["first_null $.user"]);
  });

  it("children of a sometimes-null object are still required when it is present", () => {
    const s = schemaFromSamples(times(30, (i) => ({ user: i % 2 ? null : { id: 1 } })));
    expect(kinds(s, { user: {} })).toEqual(["field_disappeared $.user.id"]);
    expect(toTypeScript(s, "R")).toMatch(/id: number/);
  });

  it("an id that changes type alerts even though its values always change", () => {
    const s = schemaFromSamples(times(20, (i) => ({ userId: i })));
    expect(kinds(s, { userId: "u_1" })).toEqual(["type_changed $.userId"]);
  });

  it("per-request noise never alerts", () => {
    const s = schemaFromRepeated({ requestId: "a", next_page_token: "b" }, 20);
    expect(kinds(s, { requestId: 5 })).toEqual([]);
  });

  it("the response root changing type alerts", () => {
    expect(kinds(schemaFromRepeated({ a: 1 }, 20), [1])).toEqual(["type_changed $"]);
  });

  it("a field seen with two types repeatedly is polymorphic, not drifting", () => {
    const s = schemaFromSamples(times(20, (i) => ({ ref: i % 2 ? "x" : { id: 1 } })));
    expect(kinds(s, { ref: "x" })).toEqual([]);
    expect(toZod(s, "R")).toMatch(/z\.union\(/);
  });

  it("does not cry drift on an endpoint seen twice", () => {
    const s = schemaFromRepeated({ a: 1 }, 2);
    expect(drift(s, { a: "x" })).toEqual([]);
    expect(detectNewFields(s, shape({ a: 1, b: 2 }))).toEqual([]);
  });

  it("object keys named like Object.prototype members are ordinary fields", () => {
    const v = JSON.parse('{"constructor":"x","toString":1,"__proto__":{"evil":1}}');
    const s = schemaFromRepeated(v, 12);
    expect(s.root.children.constructor.seen).toBe(12);
    expect(kinds(s, {})).toEqual(["field_disappeared $.constructor", "field_disappeared $.toString"]);
    expect(Object.prototype.evil).toBeUndefined();
    expect(Object.seen).toBeUndefined();
  });

  it("an object keyed by ids is a dictionary: new ids are not new fields", () => {
    const s = schemaFromSamples(times(12, (i) => ({ byId: { [1000 + i]: { name: "a" } } })));
    expect(detectNewFields(s, shape({ byId: { 9999: { name: "b" } } }))).toEqual([]);
    expect(kinds(s, { byId: {} })).toEqual([]);
    expect(kinds(s, { byId: { 5: { name: 1 } } })).toEqual(["type_changed $.byId.{key}.name"]);
    expect(toTypeScript(s, "R")).toContain("Record<string, {");
    expect(JSON.parse(toJSONSchema(s, "R")).properties.byId.additionalProperties.type).toBe("object");
  });
});

describe("values", () => {
  const roles = ["admin", "member"];
  const salted = (v) => redactShape(shape(v), { salt: "s" });

  it("new enum values are noticed in shapes-only mode without storing any value", () => {
    let s = null;
    for (let i = 0; i < 20; i++) s = observe(s, salted({ role: roles[i % 2] }), i);
    expect(JSON.stringify(s)).not.toMatch(/admin|member/);
    expect(detectDrift(s, salted({ role: "admin" }))).toEqual([]);
    const [e] = detectDrift(s, salted({ role: "owner" }));
    expect(e).toMatchObject({ type: "new_enum_value", before: "2 known values", after: "a value never seen before" });
  });

  it("fingerprints depend on the salt and skip personal, long and formatted text", () => {
    expect(fingerprint("a", "x")).not.toBe(fingerprint("b", "x"));
    const s = salted({ firstName: "Ada", token: "abc", note: "two words", mail: "a@b.co", state: "open" });
    expect(Object.keys(s.children).filter((k) => s.children[k].hs)).toEqual(["state"]);
  });

  it("free text and booleans are not enums", () => {
    const s = schemaFromSamples(times(9, (i) => ({ title: `t${i % 7}`, on: true })));
    expect(kinds(s, { title: "new", on: false })).toEqual([]);
  });

  it("dollars turning into cents is a range finding, ordinary variation is not", () => {
    const s = schemaFromSamples(times(30, (i) => ({ price: 19.99 + i })));
    expect(kinds(s, { price: 95.5 })).toEqual([]);
    expect(drift(s, { price: 1999 })).toMatchObject([{ type: "value_range", severity: "medium" }]);
    expect(kinds(s, { price: -3 })).toEqual(["value_range $.price"]);
  });

  it("stored values stay bounded however much traffic arrives", () => {
    const s = schemaFromSamples(times(400, (i) => ({ blob: `v${i}`, name: `n${i % 40}` })));
    const { blob, name } = s.root.children;
    expect(blob.volatile).toBe(true);
    expect(blob.distinctValues.size).toBeLessThanOrEqual(DISTINCT_MAX);
    expect(name.distinctValues.size).toBe(0);
    expect(Object.keys(name.enumValues)).toEqual([]);
    expect(enumCandidate(name)).toBeNull();
  });
});

describe("comparing contracts", () => {
  it("an integer satisfies a declared number, but only against a reference", () => {
    const num = schemaFromRepeated({ n: 1.5 }, 12), int = schemaFromRepeated({ n: 1 }, 12);
    expect(diffSchemas(num, int, { reference: true })).toEqual([]);
    expect(diffSchemas(int, num, { reference: true })).toMatchObject([{ kind: "type_mismatch" }]);
  });

  it("list items are compared too", () => {
    const a = schemaFromRepeated({ l: [{ id: 1 }] }, 12), b = schemaFromRepeated({ l: [{ id: "x" }] }, 12);
    expect(diffSchemas(a, b)).toMatchObject([{ path: "$.l[].id", kind: "type_mismatch" }]);
  });

  it("a baseline approved from few samples is enforced immediately", () => {
    const b = makeBaseline({ id: "x", schema: schemaFromRepeated({ id: 1, name: "a" }, 2) });
    expect(driftVsBaseline(b, shape({ id: "1" })).map((e) => e.type).sort()).toEqual(["field_disappeared", "type_changed"]);
  });

  it("exports parenthesise nullable list items and allow null in enums", () => {
    const s = schemaFromSamples(times(20, (i) => ({ l: ["a", null], role: i % 5 ? ["x", "y"][i % 2] : null })));
    expect(toTypeScript(s, "R")).toMatch(/l: \(.+ \| null\)\[\]/);
    expect(JSON.parse(toJSONSchema(s, "R")).properties.role.enum).toContain(null);
  });

  it("a list or nullable root exports as a type alias", () => {
    expect(toTypeScript(schemaFromRepeated([{ id: 1 }], 12), "R")).toMatch(/^export type R = \{[\s\S]+\}\[\];$/);
  });
});
