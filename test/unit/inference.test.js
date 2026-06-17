import { describe, it, expect } from "vitest";
import {
  CONF, observe, fieldFirstSeen, presenceRatio, isExpected,
  dominantType, isNullable, enumCandidate,
} from "../../extension/src/lib/inference.js";
import { buildShape } from "../../extension/src/lib/shape.js";
import { schemaFromRepeated, schemaFromSamples } from "../helpers/fixtures.js";

const obs = (schema, v, ts) => observe(schema, buildShape(v, 0), ts);

describe("observe / mergeNode", () => {
  it("should accumulate observation counts", () => {
    const s = schemaFromRepeated({ a: 1 }, 5);
    expect(s.observations).toBe(5);
    expect(s.root.seen).toBe(5);
    expect(s.root.children.a.seen).toBe(5);
  });

  it("should track presence of optional fields separately", () => {
    let s = null;
    for (let i = 0; i < 10; i++) s = obs(s, i < 3 ? { a: 1, opt: 2 } : { a: 1 }, 1000 + i);
    expect(s.root.children.a.seen).toBe(10);
    expect(s.root.children.opt.seen).toBe(3);
  });

  it("should count int vs float for number refinement", () => {
    let s = obs(null, { n: 1 });
    s = obs(s, { n: 2 });
    expect(s.root.children.n.intCount).toBe(2);
    expect(s.root.children.n.floatCount).toBe(0);
    s = obs(s, { n: 1.5 });
    expect(s.root.children.n.floatCount).toBe(1);
  });

  it("should track nullability separately from absence", () => {
    let s = obs(null, { x: 1 });
    s = obs(s, { x: null });
    expect(s.root.children.x.nullCount).toBe(1);
    expect(isNullable(s.root.children.x)).toBe(true);
  });

  it("should record first-seen timestamps", () => {
    let s = obs(null, { a: 1 }, 5000);
    s = obs(s, { a: 1, b: 2 }, 6000);
    expect(s.root.children.a.firstSeen).toBe(5000);
    expect(s.root.children.b.firstSeen).toBe(6000);
  });

  it("should merge array element schemas", () => {
    const s = schemaFromRepeated({ list: [{ id: 1 }] }, 3);
    expect(s.root.children.list.element.children.id.seen).toBe(3);
  });
});

describe("confidence model", () => {
  it("presenceRatio should be seen/parentSeen", () => {
    expect(presenceRatio({ seen: 9 }, 10)).toBe(0.9);
    expect(presenceRatio({ seen: 1 }, 0)).toBe(0);
  });

  it("isExpected should require minObs AND presence threshold", () => {
    const s = schemaFromRepeated({ a: 1 }, 10);
    expect(isExpected(s.root.children.a, s.root.seen)).toBe(true);
  });

  it("should NOT promote a field below minObs", () => {
    const s = schemaFromRepeated({ a: 1 }, 9);
    expect(isExpected(s.root.children.a, s.root.seen)).toBe(false);
  });

  it("should NOT promote a rarely-present field", () => {
    let s = null;
    for (let i = 0; i < 20; i++) s = obs(s, i < 2 ? { a: 1, rare: 1 } : { a: 1 }, 1000 + i);
    expect(isExpected(s.root.children.rare, s.root.seen)).toBe(false);
  });

  it("should honor a per-endpoint threshold override", () => {
    const s = schemaFromRepeated({ a: 1 }, 5);
    expect(isExpected(s.root.children.a, s.root.seen, { minObs: 3, presence: 0.9 })).toBe(true);
  });

  it("CONF defaults match the PRD (≥90% of ≥10 obs)", () => {
    expect(CONF.minObs).toBe(10);
    expect(CONF.presence).toBe(0.9);
  });
});

describe("dominantType", () => {
  it("should pick the most-seen non-null type", () => {
    let s = obs(null, { x: 1 });
    s = obs(s, { x: 2 });
    s = obs(s, { x: null });
    expect(dominantType(s.root.children.x)).toBe("integer");
  });

  it("should report number when floats are present", () => {
    const s = schemaFromSamples([{ x: 1 }, { x: 2.5 }]);
    expect(dominantType(s.root.children.x)).toBe("number");
  });

  it("should report integer for pure ints", () => {
    const s = schemaFromRepeated({ x: 3 }, 2);
    expect(dominantType(s.root.children.x)).toBe("integer");
  });
});

describe("enumCandidate", () => {
  it("should promote a small, stable value set to an enum", () => {
    const s = schemaFromSamples(
      Array.from({ length: 9 }, (_, i) => ({ role: ["a", "b", "c"][i % 3] })),
    );
    expect(enumCandidate(s.root.children.role)).toEqual(expect.arrayContaining(["a", "b", "c"]));
  });

  it("should not promote when too few samples", () => {
    const s = schemaFromRepeated({ role: "a" }, 3);
    expect(enumCandidate(s.root.children.role)).toBeNull();
  });

  it("should bail out once the value set exceeds enumMax", () => {
    const s = schemaFromSamples(
      Array.from({ length: 20 }, (_, i) => ({ id: "v" + i })),
    );
    expect(enumCandidate(s.root.children.id)).toBeNull();
    expect(s.root.children.id.enumStable).toBe(false);
  });
});

describe("volatility detection (6.5)", () => {
  it("should mark *_at / timestamp / id-ish names volatile", () => {
    const s = schemaFromRepeated({ created_at: "2024-01-01T00:00:00Z", requestId: "x", name: "stable" }, 3);
    expect(s.root.children.created_at.volatile).toBe(true);
    expect(s.root.children.requestId.volatile).toBe(true);
    expect(s.root.children.name.volatile).toBe(false);
  });

  it("should mark always-unique high-entropy values volatile", () => {
    const s = schemaFromSamples(
      Array.from({ length: 10 }, (_, i) => ({ blob: "value-" + i })),
    );
    expect(s.root.children.blob.volatile).toBe(true);
  });

  it("should respect a manual stable override on a volatile-named field", () => {
    let s = schemaFromRepeated({ userId: "u1" }, 3);
    s.root.children.userId.volatileOverride = "stable";
    s = obs(s, { userId: "u1" });
    expect(s.root.children.userId.volatile).toBe(false);
  });

  it("should respect a manual volatile override on a stable field", () => {
    let s = schemaFromRepeated({ plain: "hi" }, 3);
    s.root.children.plain.volatileOverride = "volatile";
    s = obs(s, { plain: "hi" });
    expect(s.root.children.plain.volatile).toBe(true);
  });
});

describe("fieldFirstSeen (F11)", () => {
  it("should flatten field paths with first-seen ts sorted ascending", () => {
    let s = obs(null, { a: 1 }, 1000);
    s = obs(s, { a: 1, b: { c: 2 } }, 2000);
    const tl = fieldFirstSeen(s);
    const paths = tl.map((t) => t.path);
    expect(paths).toContain("$.a");
    expect(paths).toContain("$.b");
    expect(paths).toContain("$.b.c");
    expect(tl[0].firstSeen).toBeLessThanOrEqual(tl[tl.length - 1].firstSeen);
  });

  it("should include array element fields", () => {
    const s = schemaFromRepeated({ items: [{ id: 1 }] }, 2);
    const paths = fieldFirstSeen(s).map((t) => t.path);
    expect(paths.some((p) => p.includes("[]"))).toBe(true);
  });

  it("should return empty for an empty schema", () => {
    expect(fieldFirstSeen({ root: null })).toEqual([]);
  });
});
