// Spec dialects and matching: YAML, Swagger 2.0, alternatives, server locations.
import { describe, it, expect } from "vitest";
import { parseSpec, diffSpecAgainstTraffic, recordsFor, indexRecords } from "../../extension/src/lib/spec.js";
import { isExpected, isNullable, knownTypes } from "../../extension/src/lib/inference.js";
import { detectDrift } from "../../extension/src/lib/drift.js";
import { buildShape } from "../../extension/src/lib/shape.js";
import { specToJSON } from "../../extension/ui/spec-text.js";
import { schemaFromRepeated } from "../helpers/fixtures.js";

const json = (schema) => ({ responses: { 200: { content: { "application/json": { schema } } } } });
const spec = (schema, extra = {}) => parseSpec({ openapi: "3.1.0", paths: { "/x": { get: json(schema) } }, ...extra });
const obj = (properties, required = Object.keys(properties)) => ({ type: "object", required, properties });
const rec = (over = {}, value = { id: 1 }) => ({ id: over.host || "own", origin: "https://app.acme.com", label: "GET /x", kind: "rest",
  method: "GET", path: "/x", statusClass: "2xx", schema: schemaFromRepeated(value, 20), ...over });

describe("YAML", () => {
  const yaml = `openapi: 3.1.0
info: { title: Pets }
paths:
  /pets/{id}:
    get:
      responses:
        200:
          content:
            application/json:
              schema:
                type: object
                required: [id]
                properties:
                  id: { type: integer }
                  born: { type: string, example: 2020-01-01 }
`;
  it("should import a YAML document", async () => {
    const { endpoints, info } = parseSpec(await specToJSON(yaml));
    expect(info.title).toBe("Pets");
    expect(endpoints[0]).toMatchObject({ label: "GET /pets/{param}" });
  });
  it("should pass JSON through untouched", async () => expect(await specToJSON(' {"a":1} ')).toBe('{"a":1}'));
  it("should explain invalid YAML and non-documents", async () => {
    await expect(specToJSON("a: [1")).rejects.toThrow(/Not valid YAML/);
    await expect(specToJSON("just text")).rejects.toThrow(/not an OpenAPI/);
  });
  it("should refuse an alias bomb instead of exhausting memory", async () => {
    const lines = ["a0: &a0 [x,x,x,x,x,x,x,x,x,x]"];
    for (let i = 1; i < 10; i++) lines.push(`a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(",")}]`);
    await expect(specToJSON(lines.join("\n"))).rejects.toThrow(/unreasonable size/);
  });
});

describe("Swagger 2.0", () => {
  const doc = { swagger: "2.0", host: "api.acme.com", basePath: "/v2", definitions: { User: obj({ id: { type: "integer" }, nick: { type: "string", "x-nullable": true } }) },
    paths: { "/users/{id}": { put: { parameters: [{ in: "body", name: "b", schema: { $ref: "#/definitions/User" } }],
      responses: { 200: { schema: { $ref: "#/definitions/User" } } } } } } };
  it("should read responses, body parameters, definitions and nullability", () => {
    const [ep] = parseSpec(doc).endpoints;
    expect(ep.hosts).toEqual(["api.acme.com"]);
    expect(isNullable(ep.schema.root.children.nick)).toBe(true);
    expect(ep.reqSchema.root.children.id).toBeDefined();
  });
  it("should match traffic under basePath", () => {
    const r = diffSpecAgainstTraffic(parseSpec(doc).endpoints, [rec({ method: "PUT", path: "/v2/users/{param}", host: "api.acme.com" })]);
    expect(r.matched).toHaveLength(1);
  });
});

describe("alternatives", () => {
  const card = obj({ kind: { type: "string", enum: ["card"] }, last4: { type: "string" } });
  const bank = obj({ kind: { type: "string", enum: ["bank"] }, iban: { type: "string" } });
  const { schema } = spec({ oneOf: [card, bank] }).endpoints[0];
  const against = (v) => detectDrift(schema, buildShape(v)).map((e) => `${e.type} ${e.path}`);

  it("should accept every declared variant", () => {
    expect(against({ kind: "card", last4: "1" })).toEqual([]);
    expect(against({ kind: "bank", iban: "x" })).toEqual([]);
  });
  it("should still require what all variants share", () => {
    expect(against({ last4: "1" })).toEqual(["field_disappeared $.kind"]);
    expect(against({ kind: "crypto" })).toEqual(["new_enum_value $.kind"]);
  });
  it("should combine scalar alternatives, type lists and null", () => {
    const [ep] = spec(obj({ a: { anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] }, b: { type: ["string", "boolean"] } })).endpoints;
    const { a, b } = ep.schema.root.children;
    expect(knownTypes(a).sort()).toEqual(["integer", "string"]);
    expect(isNullable(a)).toBe(true);
    expect(knownTypes(b).sort()).toEqual(["boolean", "string"]);
  });
  it("should apply shared properties to each variant", () => {
    const [ep] = spec({ ...obj({ id: { type: "integer" } }), oneOf: [card, bank] }).endpoints;
    expect(isExpected(ep.schema.root.children.id, 100)).toBe(true);
  });
  it("should allow any key where additionalProperties does", () => {
    const [ep] = spec({ type: "object", additionalProperties: { type: "integer" } }).endpoints;
    expect(diffSpecAgainstTraffic([ep], [rec({}, { whatever: 1 })]).matched[0].divergences).toEqual([]);
  });
  it("should treat members of an optional object as required within it", () => {
    const [ep] = spec(obj({ meta: obj({ v: { type: "integer" }, w: { type: "string" } }, ["v"]) }, [])).endpoints;
    const { meta } = ep.schema.root.children;
    expect(isExpected(meta, 100)).toBe(false);
    expect(isExpected(meta.children.v, meta.types.object)).toBe(true);
    expect(isExpected(meta.children.w, meta.types.object)).toBe(false);
  });
  it("should stop on a schema that branches forever", () => {
    const Node = obj(Object.fromEntries([..."abcdef"].map((k) => [k, { $ref: "#/components/schemas/Node" }])));
    const started = performance.now();
    spec({ $ref: "#/components/schemas/Node" }, { components: { schemas: { Node } } });
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("matching hosts", () => {
  const at = (url) => spec(obj({ id: { type: "integer" } }), { servers: [{ url }] }).endpoints;
  const own = rec(), api = rec({ host: "api.acme.com" }), other = rec({ host: "cdn.other.com" });

  it("should prefer the declared host over a namesake elsewhere", () => {
    expect(recordsFor(at("https://api.acme.com")[0], indexRecords([own, api, other]))).toEqual([api]);
  });
  it("should fall back to the page's own host, e.g. when browsing staging", () => {
    expect(recordsFor(at("https://prod.acme.com")[0], indexRecords([other, own]))).toEqual([own]);
  });
  it("should match under the server's base path", () => {
    const based = rec({ path: "/api/v1/x" });
    expect(recordsFor(at("/api/v1")[0], indexRecords([based]))).toEqual([based]);
  });
  it("should set other companies' APIs aside instead of calling them undocumented", () => {
    const r = diffSpecAgainstTraffic(at("https://api.acme.com"), [api, rec({ host: "t.analytics.io", path: "/collect", id: "t" })]);
    expect(r.onlyInTraffic).toEqual([]);
    expect(r.skipped).toMatchObject([{ kind: "other-host" }]);
  });
  it("should compare every query variant of a declared path", () => {
    expect(recordsFor(at("/")[0], indexRecords([rec({ id: "a", query: "type=a" }), rec({ id: "b", query: "type=b" })]))).toHaveLength(2);
  });
});
