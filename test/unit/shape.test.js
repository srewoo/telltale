import { describe, it, expect } from "vitest";
import {
  jsonish, buildShape, redactShape, redactPII, parseGqlInfo,
} from "../../extension/src/lib/shape.js";

describe("jsonish", () => {
  it.each([
    ["application/json", true],
    ["application/json; charset=utf-8", true],
    ["application/vnd.api+json", true],
    ["text/html", false],
    ["text/plain", false],
    ["", false],
  ])("should classify %s as %s", (ct, expected) => {
    expect(jsonish(ct)).toBe(expected);
  });

  it("should be falsy for null/undefined", () => {
    expect(jsonish(null)).toBe(false);
    expect(jsonish(undefined)).toBe(false);
  });
});

describe("buildShape", () => {
  it("should describe primitives with sampled values", () => {
    expect(buildShape(42)).toEqual({ type: "number", int: true, v: 42 });
    expect(buildShape(3.14)).toEqual({ type: "number", int: false, v: 3.14 });
    expect(buildShape(true)).toEqual({ type: "boolean", v: true });
    expect(buildShape(null)).toEqual({ type: "null" });
  });

  it("should detect string formats", () => {
    expect(buildShape("a@b.com").fmt).toBe("email");
    expect(buildShape("https://x.com").fmt).toBe("url");
    expect(buildShape("3b241101-e2bb-4255-8caf-4136c566a962").fmt).toBe("uuid");
    expect(buildShape("2024-01-02T03:04:05Z").fmt).toBe("date");
  });

  it("should sample short strings but omit long ones", () => {
    expect(buildShape("short").v).toBe("short");
    const long = "x".repeat(100);
    expect(buildShape(long).v).toBeUndefined();
  });

  it("should describe objects recursively", () => {
    const s = buildShape({ a: 1, b: { c: "x" } });
    expect(s.type).toBe("object");
    expect(s.children.a.type).toBe("number");
    expect(s.children.b.children.c.type).toBe("string");
  });

  it("should describe arrays and unify element shapes", () => {
    const s = buildShape([{ a: 1 }, { a: 2, b: 3 }]);
    expect(s.type).toBe("array");
    expect(s.len).toBe(2);
    expect(s.element.type).toBe("object");
    expect(Object.keys(s.element.children)).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("should produce a union element for heterogeneous arrays", () => {
    const s = buildShape([1, "two"]);
    expect(s.element.type).toBe("union");
    expect(s.element.of).toEqual(["number", "string"]);
  });

  it("should handle empty arrays without an element", () => {
    const s = buildShape([]);
    expect(s.type).toBe("array");
    expect(s.element).toBeUndefined();
  });

  it("should cap excessive nesting depth", () => {
    let deep = 0;
    for (let i = 0; i < 20; i++) deep = { n: deep };
    const s = buildShape(deep);
    // somewhere down the tree a node is capped
    const json = JSON.stringify(s);
    expect(json).toContain("\"capped\":true");
  });

  it("should cap objects with too many keys", () => {
    const big = {};
    for (let i = 0; i < 300; i++) big["k" + i] = i;
    expect(buildShape(big).capped).toBe(true);
  });

  it("should return unknown for unsupported types", () => {
    expect(buildShape(undefined)).toEqual({ type: "unknown" });
  });
});

describe("redactShape", () => {
  it("should strip sampled scalar values recursively", () => {
    const s = buildShape({ a: 1, b: { c: "secret" }, arr: ["x"] });
    redactShape(s);
    expect(s.children.a.v).toBeUndefined();
    expect(s.children.b.children.c.v).toBeUndefined();
    expect(s.children.arr.element.v).toBeUndefined();
  });

  it("should preserve structure and types", () => {
    const s = redactShape(buildShape({ a: 1 }));
    expect(s.children.a.type).toBe("number");
  });

  it("should tolerate non-object input", () => {
    expect(redactShape(null)).toBe(null);
    expect(redactShape(5)).toBe(5);
  });
});

describe("redactPII (B6 / §9)", () => {
  it("should strip values of fields whose NAME looks like PII", () => {
    const s = buildShape({ password: "hunter2", apiKey: "k-123", phone: "123", note: "keepme" }, 0);
    redactPII(s, null);
    expect(s.children.password.v).toBeUndefined();
    expect(s.children.apiKey.v).toBeUndefined();
    expect(s.children.phone.v).toBeUndefined();
    expect(s.children.note.v).toBe("keepme"); // non-PII retained
  });

  it("should strip email-formatted values regardless of field name", () => {
    const s = buildShape({ contact: "user@example.com", city: "Berlin" }, 0);
    redactPII(s, null);
    expect(s.children.contact.v).toBeUndefined();
    expect(s.children.city.v).toBe("Berlin");
  });

  it("should strip JWT and credit-card shaped values by pattern", () => {
    const s = buildShape({
      session: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abc-DEF_123",
      pan: "4111 1111 1111 1111",
      qty: "12",
    }, 0);
    redactPII(s, null);
    expect(s.children.session.v).toBeUndefined();
    expect(s.children.pan.v).toBeUndefined();
    expect(s.children.qty.v).toBe("12"); // short number-string kept
  });

  it("should recurse into nested objects and array elements", () => {
    const s = buildShape({ user: { email: "a@b.com", name: "Ann" }, tokens: ["secret-abc"] }, 0);
    redactPII(s, null);
    expect(s.children.user.children.email.v).toBeUndefined();
    expect(s.children.user.children.name.v).toBe("Ann");
    // array under a PII-ish name "tokens" → element values stripped
    expect(s.children.tokens.element.v).toBeUndefined();
  });

  it("should leave non-PII numeric and boolean values intact", () => {
    const s = buildShape({ count: 5, active: true }, 0);
    redactPII(s, null);
    expect(s.children.count.v).toBe(5);
    expect(s.children.active.v).toBe(true);
  });

  it("should tolerate non-object input", () => {
    expect(redactPII(null, null)).toBe(null);
  });
});

describe("parseGqlInfo", () => {
  it("should parse operation name + kind from a query body", () => {
    const info = parseGqlInfo(JSON.stringify({ query: "query GetUser { user { id } }" }));
    expect(info).toEqual({ name: "GetUser", kind: "query", hash: null });
  });

  it("should prefer explicit operationName", () => {
    const info = parseGqlInfo(JSON.stringify({ operationName: "Named", query: "query Other { x }" }));
    expect(info.name).toBe("Named");
    expect(info.kind).toBe("query");
  });

  it("should detect mutations and subscriptions", () => {
    expect(parseGqlInfo(JSON.stringify({ query: "mutation Pay { pay }" })).kind).toBe("mutation");
    expect(parseGqlInfo(JSON.stringify({ query: "subscription S { onX }" })).kind).toBe("subscription");
  });

  it("should read a persisted-query hash", () => {
    const body = JSON.stringify({ extensions: { persistedQuery: { sha256Hash: "deadbeef" } } });
    expect(parseGqlInfo(body).hash).toBe("deadbeef");
  });

  it("should take the first operation from a batch array", () => {
    const body = JSON.stringify([{ query: "query First { a }" }, { query: "query Second { b }" }]);
    expect(parseGqlInfo(body).name).toBe("First");
  });

  it("should return null for non-GraphQL or invalid bodies", () => {
    expect(parseGqlInfo(JSON.stringify({ foo: 1 }))).toBeNull();
    expect(parseGqlInfo("not json")).toBeNull();
    expect(parseGqlInfo(null)).toBeNull();
    expect(parseGqlInfo(123)).toBeNull();
  });
});
