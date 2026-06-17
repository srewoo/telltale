import { describe, it, expect } from "vitest";
import {
  normalizePath, inferEnv, statusClass, signatureFor, shapeKey,
} from "../../extension/src/lib/signature.js";

describe("normalizePath", () => {
  it("should collapse numeric id segments to {param}", () => {
    expect(normalizePath("/users/12345/orders")).toBe("/users/{param}/orders");
  });

  it("should collapse UUID segments to {param}", () => {
    expect(normalizePath("/items/3b241101-e2bb-4255-8caf-4136c566a962"))
      .toBe("/items/{param}");
  });

  it("should collapse ULID segments to {param}", () => {
    expect(normalizePath("/o/01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe("/o/{param}");
  });

  it("should collapse long hex hashes to {param}", () => {
    expect(normalizePath("/blob/0123456789abcdef0123")).toBe("/blob/{param}");
  });

  it("should collapse long mixed high-entropy tokens", () => {
    expect(normalizePath("/order/order-12ab34cd56")).toBe("/order/{param}");
  });

  it("should keep short static segments", () => {
    expect(normalizePath("/api/v1/users")).toBe("/api/v1/users");
  });

  it("should return / for the root path", () => {
    expect(normalizePath("/")).toBe("/");
  });

  it("should decode percent-encoded segments before testing", () => {
    expect(normalizePath("/search/hello%20world")).toBe("/search/hello world");
  });

  it("should tolerate malformed percent-encoding", () => {
    expect(normalizePath("/x/%E0%A4%A")).toContain("/x/");
  });
});

describe("inferEnv", () => {
  it.each([
    ["http://localhost:3000", "dev"],
    ["http://127.0.0.1", "dev"],
    ["https://app.local", "dev"],
    ["https://api.test", "dev"],
    ["https://dev.acme.com", "dev"],
    ["https://staging.acme.com", "staging"],
    ["https://qa-api.acme.com", "staging"],
    ["https://uat.acme.com", "staging"],
    ["https://preprod.acme.com", "staging"],
    ["https://app.acme.com", "prod"],
  ])("should classify %s as %s", (origin, env) => {
    expect(inferEnv(origin)).toBe(env);
  });

  it("should default to prod for an unparseable origin", () => {
    expect(inferEnv("not a url")).toBe("prod");
  });
});

describe("statusClass", () => {
  it.each([
    [200, "2xx"], [201, "2xx"], [301, "3xx"], [404, "4xx"], [500, "5xx"],
  ])("should map %i to %s", (status, cls) => {
    expect(statusClass(status)).toBe(cls);
  });

  it("should map a missing status to 0xx", () => {
    expect(statusClass(0)).toBe("0xx");
    expect(statusClass(undefined)).toBe("0xx");
  });
});

describe("signatureFor", () => {
  it("should build a REST signature with normalized path + status class", () => {
    const sig = signatureFor(
      { method: "GET", url: "https://api.acme.com/users/42", status: 200 },
      "api.acme.com",
    );
    expect(sig.kind).toBe("rest");
    expect(sig.path).toBe("/users/{param}");
    expect(sig.statusClass).toBe("2xx");
    expect(sig.id).toBe("rest|api.acme.com|GET|/users/{param}|2xx");
    expect(sig.label).toBe("GET /users/{param}");
  });

  it("should collapse /users/1 and /users/2 to one signature", () => {
    const a = signatureFor({ method: "GET", url: "https://h/users/1", status: 200 }, "h");
    const b = signatureFor({ method: "GET", url: "https://h/users/2", status: 200 }, "h");
    expect(a.id).toBe(b.id);
  });

  it("should key GraphQL by operation name + type, not URL", () => {
    const sig = signatureFor(
      { method: "POST", url: "https://api/graphql", status: 200, gql: { kind: "query", name: "GetUser" } },
      "api",
    );
    expect(sig.kind).toBe("graphql");
    expect(sig.id).toBe("gql|api|query|GetUser|2xx");
    expect(sig.label).toBe("query GetUser");
  });

  it("should give two GraphQL operations on one URL two signatures", () => {
    const a = signatureFor({ method: "POST", url: "https://api/graphql", status: 200, gql: { kind: "query", name: "A" } }, "api");
    const b = signatureFor({ method: "POST", url: "https://api/graphql", status: 200, gql: { kind: "query", name: "B" } }, "api");
    expect(a.id).not.toBe(b.id);
  });

  it("should key persisted GraphQL queries by hash prefix", () => {
    const sig = signatureFor(
      { method: "POST", url: "https://api/graphql", status: 200, gql: { kind: "query", hash: "abcdef1234567890" } },
      "api",
    );
    expect(sig.id).toContain("persisted:abcdef12");
  });

  it("should fall back to query for GraphQL with no kind", () => {
    const sig = signatureFor({ method: "POST", url: "https://api/graphql", status: 200, gql: { name: "X" } }, "api");
    expect(sig.id).toBe("gql|api|query|X|2xx");
  });

  it("should default unparseable URLs to the raw url as path", () => {
    const sig = signatureFor({ method: "GET", url: "::::bad", status: 200 }, "h");
    expect(sig.path).toBe("::::bad");
  });
});

describe("shapeKey", () => {
  it("should ignore status class so status drift can be detected", () => {
    const ok = shapeKey({ method: "GET", url: "https://h/users/1", status: 200 }, "h");
    const err = shapeKey({ method: "GET", url: "https://h/users/1", status: 404 }, "h");
    expect(ok).toBe(err);
    expect(ok).toBe("rest|h|GET|/users/{param}");
  });

  it("should build a GraphQL shape key without status", () => {
    expect(shapeKey({ method: "POST", url: "https://h/graphql", status: 200, gql: { kind: "mutation", name: "Pay" } }, "h"))
      .toBe("gql|h|mutation|Pay");
  });

  it("should handle anonymous GraphQL and bad urls", () => {
    expect(shapeKey({ method: "POST", url: "x", status: 200, gql: {} }, "h")).toBe("gql|h|query|anonymous");
    expect(shapeKey({ method: "GET", url: "::bad", status: 200 }, "h")).toBe("rest|h|GET|::bad");
  });
});
