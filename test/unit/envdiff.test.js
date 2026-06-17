import { describe, it, expect } from "vitest";
import { matchKey, diffSchemas, diffEnvironments } from "../../extension/src/lib/envdiff.js";
import { learnedUserSchema, schemaFromRepeated, schemaFromSamples } from "../helpers/fixtures.js";

describe("matchKey", () => {
  it("should build a host-agnostic key for REST", () => {
    expect(matchKey({ kind: "rest", method: "GET", path: "/users", statusClass: "2xx" }))
      .toBe("GET|/users|2xx");
  });

  it("should key GraphQL by label + status", () => {
    expect(matchKey({ kind: "graphql", label: "query Me", statusClass: "2xx" }))
      .toBe("gql|query Me|2xx");
  });
});

describe("diffSchemas", () => {
  it("should report a field only present (and expected) in one env", () => {
    const a = learnedUserSchema();          // has email
    const b = schemaFromRepeated({ id: 1, name: "x", active: true, role: "admin" }, 12); // no email
    const out = diffSchemas(a, b);
    const only = out.find((d) => d.path === "$.email");
    expect(only.kind).toBe("only_in_a");
  });

  it("should report a type mismatch on a shared field", () => {
    const a = schemaFromRepeated({ id: 1 }, 12);
    const b = schemaFromRepeated({ id: "x" }, 12);
    const out = diffSchemas(a, b);
    expect(out.find((d) => d.path === "$.id").kind).toBe("type_mismatch");
  });

  it("should report a nullability difference", () => {
    const a = schemaFromRepeated({ name: "x" }, 12);
    const b = schemaFromSamples([...Array.from({ length: 11 }, () => ({ name: "x" })), { name: null }]);
    const out = diffSchemas(a, b);
    expect(out.find((d) => d.path === "$.name" && d.kind === "nullability")).toBeDefined();
  });

  it("should report an enum-set difference", () => {
    const a = schemaFromSamples(Array.from({ length: 12 }, (_, i) => ({ role: ["a", "b"][i % 2] })));
    const b = schemaFromSamples(Array.from({ length: 12 }, (_, i) => ({ role: ["a", "c"][i % 2] })));
    const out = diffSchemas(a, b);
    expect(out.find((d) => d.kind === "enum_diff")).toBeDefined();
  });

  it("should recurse into nested objects", () => {
    const a = schemaFromRepeated({ meta: { v: 1 } }, 12);
    const b = schemaFromRepeated({ meta: { v: "1" } }, 12);
    const out = diffSchemas(a, b);
    expect(out.find((d) => d.path === "$.meta.v" && d.kind === "type_mismatch")).toBeDefined();
  });

  it("should return [] for identical schemas", () => {
    expect(diffSchemas(learnedUserSchema(), learnedUserSchema())).toEqual([]);
  });
});

describe("diffEnvironments", () => {
  const recsA = [
    { kind: "rest", method: "GET", path: "/users", statusClass: "2xx", label: "GET /users", schema: learnedUserSchema() },
    { kind: "rest", method: "GET", path: "/onlyA", statusClass: "2xx", label: "GET /onlyA", schema: schemaFromRepeated({ a: 1 }, 12) },
  ];
  const recsB = [
    // identical contract to recsA's /users → must NOT appear in `matched`
    { kind: "rest", method: "GET", path: "/users", statusClass: "2xx", label: "GET /users", schema: learnedUserSchema() },
    { kind: "rest", method: "GET", path: "/onlyB", statusClass: "2xx", label: "GET /onlyB", schema: schemaFromRepeated({ b: 1 }, 12) },
  ];

  it("should partition matched / onlyA / onlyB", () => {
    const res = diffEnvironments(recsA, recsB);
    expect(res.onlyA.map((o) => o.label)).toContain("GET /onlyA");
    expect(res.onlyB.map((o) => o.label)).toContain("GET /onlyB");
  });

  it("should only include matched endpoints that actually diverge", () => {
    const res = diffEnvironments(recsA, recsB);
    // identical /users in both → no divergence; here B's /users matches A's → expect no entry
    const users = res.matched.find((m) => m.label === "GET /users");
    expect(users).toBeUndefined();
  });

  it("should surface divergences for matched endpoints", () => {
    const a = [{ kind: "rest", method: "GET", path: "/x", statusClass: "2xx", label: "GET /x", schema: schemaFromRepeated({ id: 1 }, 12) }];
    const b = [{ kind: "rest", method: "GET", path: "/x", statusClass: "2xx", label: "GET /x", schema: schemaFromRepeated({ id: "s" }, 12) }];
    const res = diffEnvironments(a, b);
    expect(res.matched[0].divergences[0].kind).toBe("type_mismatch");
  });
});
