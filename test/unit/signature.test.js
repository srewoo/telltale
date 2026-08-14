import { describe, it, expect } from "vitest";
import {
  normalizePath, inferEnv, statusClass, signatureFor, shapeKey,
  queryKey, setDiscriminators, getDiscriminators, DISCRIMINATORS,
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

// ---------------------------------------------------------------------------
// Query-aware identity, WebSocket and gRPC keying (v1.1).
// ---------------------------------------------------------------------------
describe("queryKey", () => {
  it("should be empty for a query-less URL, so 1.0 signatures are unchanged", () => {
    expect(queryKey("")).toBe("");
    expect(queryKey("?")).toBe("");
    expect(queryKey(undefined)).toBe("");
  });

  it("should key non-discriminator params by NAME only, so paging can't explode cardinality", () => {
    expect(queryKey("?page=2")).toBe("page");
    expect(queryKey("?page=99")).toBe("page");
  });

  it("should key discriminator params by name AND value, so ?type=a and ?type=b stay separate", () => {
    expect(queryKey("?type=user")).toBe("type=user");
    expect(queryKey("?type=order")).toBe("type=order");
  });

  it("should sort names so parameter order doesn't create phantom endpoints", () => {
    expect(queryKey("?b=1&a=2")).toBe(queryKey("?a=2&b=1"));
  });

  it("should mix discriminators and plain params deterministically", () => {
    expect(queryKey("?page=3&type=user")).toBe("page&type=user");
  });

  it("should de-duplicate repeated parameter names", () => {
    expect(queryKey("?tag=a&tag=b")).toBe("tag");
  });

  it("should cap the number of keys and the value length", () => {
    const many = "?" + Array.from({ length: 30 }, (_, i) => `p${String(i).padStart(2, "0")}=1`).join("&");
    expect(queryKey(many).split("&")).toHaveLength(12);
    const long = "?type=" + "x".repeat(200);
    expect(queryKey(long).length).toBeLessThan(50);
  });

  it("should be configurable, and restorable to the defaults", () => {
    setDiscriminators(["flavour"]);
    expect(queryKey("?flavour=vanilla")).toBe("flavour=vanilla");
    expect(queryKey("?type=user")).toBe("type");        // no longer a discriminator
    setDiscriminators(DISCRIMINATORS);
    expect(queryKey("?type=user")).toBe("type=user");
    expect(getDiscriminators()).toContain("type");
  });

  it("should be case-insensitive about discriminator names", () => {
    expect(queryKey("?Type=user")).toBe("Type=user");
  });

  it("should ignore a malformed query rather than throw", () => {
    expect(() => queryKey("?%")).not.toThrow();
  });
});

describe("signatureFor — query participation", () => {
  const obs = (url) => ({ method: "GET", url, status: 200 });

  it("should leave a query-less signature byte-identical to 1.0", () => {
    expect(signatureFor(obs("https://h/api/users"), "h").id).toBe("rest|h|GET|/api/users|2xx");
  });

  it("should split two discriminator values into two endpoints", () => {
    const a = signatureFor(obs("https://h/search?type=user"), "h");
    const b = signatureFor(obs("https://h/search?type=order"), "h");
    expect(a.id).not.toBe(b.id);
    expect(a.label).toBe("GET /search?type=user");
    expect(a.query).toBe("type=user");
  });

  it("should keep paging variants on ONE endpoint", () => {
    expect(signatureFor(obs("https://h/list?page=1"), "h").id)
      .toBe(signatureFor(obs("https://h/list?page=7"), "h").id);
  });

  it("should treat a different parameter SET as a different call shape", () => {
    expect(signatureFor(obs("https://h/list?page=1"), "h").id)
      .not.toBe(signatureFor(obs("https://h/list?page=1&sort=asc"), "h").id);
  });

  it("shapeKey should track the query too, so status drift is per query shape", () => {
    expect(shapeKey(obs("https://h/search?type=user"), "h")).toBe("rest|h|GET|/search|?type=user");
    expect(shapeKey(obs("https://h/search"), "h")).toBe("rest|h|GET|/search");
  });
});

describe("signatureFor — WebSocket", () => {
  const frame = (extra) => ({ method: "WS", url: "wss://h/socket", status: 200, ws: { path: "/socket", dir: "in", msgType: null, ...extra } });

  it("should key by path, direction and message type", () => {
    const s = signatureFor(frame({ msgType: "type:price_update" }), "h");
    expect(s.id).toBe("ws|h|/socket|in|type:price_update");
    expect(s.kind).toBe("websocket");
  });

  it("should separate inbound from outbound frames", () => {
    expect(signatureFor(frame({ dir: "in", msgType: "type:x" }), "h").id)
      .not.toBe(signatureFor(frame({ dir: "out", msgType: "type:x" }), "h").id);
  });

  it("should separate message types — the whole point of WS keying", () => {
    expect(signatureFor(frame({ msgType: "type:tick" }), "h").id)
      .not.toBe(signatureFor(frame({ msgType: "type:trade" }), "h").id);
  });

  it("should fall back to a wildcard for untyped frames", () => {
    const s = signatureFor(frame({ msgType: null }), "h");
    expect(s.id).toBe("ws|h|/socket|in|*");
    expect(s.label).toBe("WS ▾ /socket");
  });

  it("should default a missing direction to inbound and a missing path to /", () => {
    const s = signatureFor({ method: "WS", url: "wss://h", status: 200, ws: {} }, "h");
    expect(s.id).toBe("ws|h|/|in|*");
  });

  it("should label the direction visibly", () => {
    expect(signatureFor(frame({ dir: "out", msgType: "op:sub" }), "h").label).toBe("WS ▴ /socket · op:sub");
  });

  it("shapeKey should mirror the signature without a status class", () => {
    expect(shapeKey(frame({ msgType: "type:x" }), "h")).toBe("ws|h|/socket|in|type:x");
  });
});

describe("signatureFor — gRPC-web", () => {
  const call = (path, status = 200) => ({ method: "POST", url: `https://h${path}`, status, grpc: { path } });

  it("should key by the gRPC method path", () => {
    const s = signatureFor(call("/pkg.UserService/GetUser"), "h");
    expect(s.id).toBe("grpc|h|/pkg.UserService/GetUser|2xx");
    expect(s.kind).toBe("grpc");
    expect(s.label).toBe("gRPC /pkg.UserService/GetUser");
  });

  it("should separate different methods and different status classes", () => {
    expect(signatureFor(call("/S/A"), "h").id).not.toBe(signatureFor(call("/S/B"), "h").id);
    expect(signatureFor(call("/S/A"), "h").id).not.toBe(signatureFor(call("/S/A", 500), "h").id);
  });

  it("shapeKey should ignore the status class", () => {
    expect(shapeKey(call("/S/A"), "h")).toBe("grpc|h|/S/A");
    expect(shapeKey(call("/S/A", 500), "h")).toBe("grpc|h|/S/A");
  });
});

describe("signature kind precedence", () => {
  it("WebSocket should win over a GraphQL-looking body (a subscription frame is a frame)", () => {
    const s = signatureFor({ method: "WS", url: "wss://h/gql", status: 200,
      ws: { path: "/gql", dir: "in", msgType: "type:data" }, gql: { kind: "subscription", name: "OnTick" } }, "h");
    expect(s.kind).toBe("websocket");
  });

  it("gRPC should win over REST path normalization", () => {
    expect(signatureFor({ method: "POST", url: "https://h/s.S/M", status: 200, grpc: { path: "/s.S/M" } }, "h").kind).toBe("grpc");
  });
});
