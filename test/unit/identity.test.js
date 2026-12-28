// Which API an endpoint belongs to is part of what it is.
import { describe, it, expect } from "vitest";
import { signatureFor, shapeKey } from "../../extension/src/lib/signature.js";
import { matchKey, hostRole, diffEnvironments } from "../../extension/src/lib/envdiff.js";
import { toOpenAPIDoc } from "../../extension/src/lib/export.js";
import { schemaFromRepeated } from "../helpers/fixtures.js";

const PAGE = "app.acme.com";
const get = (url, extra = {}) => signatureFor({ method: "GET", url, status: 200, ...extra }, PAGE);

describe("API host in the signature", () => {
  it("should keep two APIs with the same path apart", () => {
    const a = get("https://api.a.com/v1/users"), b = get("https://api.b.com/v1/users");
    expect(a.id).not.toBe(b.id);
    expect(a).toMatchObject({ host: "api.a.com", path: "/v1/users", label: "GET api.a.com/v1/users" });
  });
  it("should leave same-origin signatures exactly as before", () => {
    expect(get(`https://${PAGE}/v1/users`)).toMatchObject({ id: `rest|${PAGE}|GET|/v1/users|2xx`, host: undefined, label: "GET /v1/users" });
  });
  it.each([
    ["GraphQL", { gql: { name: "Me", kind: "query" } }],
    ["gRPC", { grpc: { path: "/s/M" } }],
    ["WebSocket", { ws: { path: "/f", dir: "in", msgType: "type:x" } }],
  ])("should separate %s by host too", (_n, extra) => {
    expect(get("https://a.io/g", extra).id).not.toBe(get("https://b.io/g", extra).id);
    expect(shapeKey({ method: "GET", url: "https://a.io/g", ...extra }, PAGE)).toContain("a.io");
  });
});

describe("matching across environments", () => {
  it.each([["api.staging.acme.com", "api.acme.com"], ["api-stg.acme.com", "api.acme.com"], ["qa.api.acme.com", "prod.api.acme.com"]])(
    "%s and %s play the same role", (a, b) => expect(hostRole(a)).toBe(hostRole(b)));
  it("should pair staging's API with production's, not with another host", () => {
    const r = (host) => ({ kind: "rest", method: "GET", path: "/u", statusClass: "2xx", host, label: host, schema: schemaFromRepeated({ a: 1 }, 12) });
    expect(matchKey(r("api.stg.acme.com"))).toBe(matchKey(r("api.acme.com")));
    expect(diffEnvironments([r("api.stg.acme.com")], [r("api.acme.com"), r("pay.acme.com")])).toMatchObject({ onlyA: [], onlyB: [{ label: "pay.acme.com" }] });
  });
  it("should keep WebSocket message types and query variants apart", () => {
    const ws = (op) => matchKey({ kind: "websocket", op, statusClass: "2xx" });
    expect(ws("in|/f|type:a")).not.toBe(ws("in|/f|type:b"));
    const q = (query) => matchKey({ kind: "rest", method: "GET", path: "/s", query, statusClass: "2xx" });
    expect(q("type=a")).not.toBe(q("type=b"));
  });
});

describe("bulk OpenAPI export", () => {
  const r = (over, v) => ({ kind: "rest", method: "GET", path: "/u", statusClass: "2xx", label: "GET /u", schema: schemaFromRepeated(v, 12), ...over });
  it("should keep every variant that shares an operation, and name other servers", () => {
    const doc = JSON.parse(toOpenAPIDoc([r({ query: "type=a" }, { a: 1 }), r({ query: "type=b" }, { b: 1 }), r({ host: "api.x.com" }, { c: 1 })]));
    const op = doc.paths["/u"].get;
    expect(op.responses["200"].content["application/json"].schema.oneOf).toHaveLength(3);
    expect(op.servers).toEqual([{ url: "https://api.x.com" }]);
  });
  it("should put sockets and gRPC under components, not invented paths", () => {
    const doc = JSON.parse(toOpenAPIDoc([r({ kind: "websocket", label: "WS /f" }, { a: 1 })]));
    expect(doc.paths).toEqual({});
    expect(Object.keys(doc.components.schemas)).toHaveLength(1);
  });
});
