// @vitest-environment node
import { describe, it, expect } from "vitest";
import { parseSpec, normalizeTemplate, diffSpecAgainstTraffic, specKey, DECLARED_OBS } from "../../extension/src/lib/spec.js";
import { isExpected, dominantType, isNullable, enumCandidate } from "../../extension/src/lib/inference.js";
import { schemaFromRepeated } from "../helpers/fixtures.js";

const doc = (paths, components) => ({ openapi: "3.1.0", info: { title: "Orders API", version: "2" }, paths, ...(components ? { components } : {}) });
const jsonRes = (schema, code = "200") => ({ responses: { [code]: { description: "ok", content: { "application/json": { schema } } } } });

const userSchema = {
  type: "object",
  required: ["id", "name"],
  properties: {
    id: { type: "integer" },
    name: { type: "string" },
    nickname: { type: "string", nullable: true },
    role: { type: "string", enum: ["admin", "user"] },
    created: { type: "string", format: "date-time" },
    tags: { type: "array", items: { type: "string" } },
    meta: { type: "object", properties: { seen: { type: "number" } } },
  },
};

describe("normalizeTemplate", () => {
  it("should turn spec path params into the observed-path placeholder", () => {
    expect(normalizeTemplate("/users/{id}/orders/{orderId}")).toBe("/users/{param}/orders/{param}");
  });
  it("should also normalize a spec that hard-codes an id segment", () => {
    expect(normalizeTemplate("/users/12345")).toBe("/users/{param}");
  });
  it("should handle the root path", () => {
    expect(normalizeTemplate("/")).toBe("/");
    expect(normalizeTemplate(undefined)).toBe("/");
  });
});

describe("parseSpec — document handling", () => {
  it("should accept a JSON string or an object", () => {
    const spec = doc({ "/users": { get: jsonRes(userSchema) } });
    expect(parseSpec(JSON.stringify(spec)).endpoints).toHaveLength(1);
    expect(parseSpec(spec).endpoints).toHaveLength(1);
  });

  it("should reject YAML with an actionable message rather than half-parsing it", () => {
    expect(() => parseSpec("openapi: 3.1.0\npaths: {}\n")).toThrow(/JSON/i);
  });

  it("should reject Swagger 1.x, non-OpenAPI JSON, empty and malformed input", () => {
    expect(() => parseSpec({ swagger: "1.2", paths: {} })).toThrow(/Unsupported Swagger/);
    expect(() => parseSpec({ paths: {} })).toThrow(/Not an OpenAPI/);
    expect(() => parseSpec("")).toThrow(/empty/i);
    expect(() => parseSpec("{oops")).toThrow(/not valid JSON/i);
    expect(() => parseSpec(null)).toThrow();
  });

  it("should throw when there is nothing comparable in the document", () => {
    expect(() => parseSpec(doc({ "/ping": { get: { responses: { 204: { description: "no content" } } } } })))
      .toThrow(/No JSON success responses/);
  });

  it("should warn about operations it had to skip, without failing", () => {
    const r = parseSpec(doc({
      "/users": { get: jsonRes(userSchema) },
      "/ping": { get: { responses: { 204: { description: "no content" } } } },
    }));
    expect(r.endpoints).toHaveLength(1);
    expect(r.warnings.join(" ")).toMatch(/GET \/ping/);
  });

  it("should skip non-2xx responses", () => {
    const r = parseSpec(doc({ "/users": { get: { responses: {
      200: { description: "ok", content: { "application/json": { schema: userSchema } } },
      404: { description: "nope", content: { "application/json": { schema: { type: "object" } } } },
    } } } }));
    expect(r.endpoints).toHaveLength(1);
    expect(r.endpoints[0].statusClass).toBe("2xx");
  });

  it("should carry info + operationId + a request-body schema", () => {
    const r = parseSpec(doc({ "/users": { post: {
      operationId: "createUser",
      requestBody: { content: { "application/json": { schema: { type: "object", required: ["name"], properties: { name: { type: "string" } } } } } },
      ...jsonRes(userSchema, "201"),
    } } }));
    expect(r.info.title).toBe("Orders API");
    const ep = r.endpoints[0];
    expect(ep).toMatchObject({ method: "POST", operationId: "createUser", statusClass: "2xx" });
    expect(ep.reqSchema.root.children.name).toBeDefined();
  });

  it("should treat any json-ish media type as the JSON contract", () => {
    const r = parseSpec(doc({ "/u": { get: { responses: { 200: { description: "ok",
      content: { "application/vnd.api+json": { schema: userSchema } } } } } } }));
    expect(r.endpoints).toHaveLength(1);
  });
});

describe("parseSpec — declared schema semantics", () => {
  const ep = parseSpec(doc({ "/users/{id}": { get: jsonRes(userSchema) } })).endpoints[0];
  const root = ep.schema.root;

  it("should clear the confidence gate for required properties", () => {
    expect(isExpected(root.children.id, root.seen)).toBe(true);
    expect(isExpected(root.children.name, root.seen)).toBe(true);
    expect(ep.schema.observations).toBe(DECLARED_OBS);
  });

  it("should mark non-required properties optional (below the presence gate)", () => {
    expect(isExpected(root.children.role, root.seen)).toBe(false);
    expect(isExpected(root.children.tags, root.seen)).toBe(false);
  });

  it("should distinguish integer from number", () => {
    expect(dominantType(root.children.id)).toBe("integer");
    expect(dominantType(root.children.meta.children.seen)).toBe("number");
  });

  it("should honour nullable", () => {
    expect(isNullable(root.children.nickname)).toBe(true);
    expect(isNullable(root.children.name)).toBe(false);
  });

  it("should convert enum to an enum candidate", () => {
    expect(enumCandidate(root.children.role)).toEqual(["admin", "user"]);
  });

  it("should map formats", () => {
    expect(root.children.created.formats.date).toBeGreaterThan(0);
  });

  it("should recurse arrays and objects", () => {
    expect(dominantType(root.children.tags)).toBe("array");
    expect(dominantType(root.children.tags.element)).toBe("string");
    expect(dominantType(root.children.meta)).toBe("object");
  });

  it("should give every node a real Set so a declared schema can be pinned and observed against", () => {
    expect(root.distinctValues).toBeInstanceOf(Set);
    expect(root.children.name.distinctValues).toBeInstanceOf(Set);
  });

  it("should support OAS 3.1 type arrays containing null", () => {
    const e = parseSpec(doc({ "/x": { get: jsonRes({ type: "object", required: ["a"],
      properties: { a: { type: ["string", "null"] } } }) } })).endpoints[0];
    expect(isNullable(e.schema.root.children.a)).toBe(true);
    expect(dominantType(e.schema.root.children.a)).toBe("string");
  });
});

describe("parseSpec — $ref, allOf, oneOf", () => {
  it("should resolve component refs", () => {
    const r = parseSpec(doc(
      { "/users": { get: jsonRes({ $ref: "#/components/schemas/User" }) } },
      { schemas: { User: userSchema } },
    ));
    expect(r.endpoints[0].schema.root.children.name).toBeDefined();
  });

  it("should resolve refs nested inside properties and array items", () => {
    const r = parseSpec(doc(
      { "/users": { get: jsonRes({ type: "array", items: { $ref: "#/components/schemas/User" } }) } },
      { schemas: { User: userSchema } },
    ));
    expect(r.endpoints[0].schema.root.element.children.id).toBeDefined();
  });

  it("should merge allOf members", () => {
    const r = parseSpec(doc(
      { "/u": { get: jsonRes({ allOf: [
        { $ref: "#/components/schemas/Base" },
        { type: "object", required: ["extra"], properties: { extra: { type: "boolean" } } },
      ] }) } },
      { schemas: { Base: { type: "object", required: ["id"], properties: { id: { type: "integer" } } } } },
    ));
    const root = r.endpoints[0].schema.root;
    expect(isExpected(root.children.id, root.seen)).toBe(true);
    expect(isExpected(root.children.extra, root.seen)).toBe(true);
  });

  it("should accept every branch of oneOf, requiring only what all branches require", () => {
    const r = parseSpec(doc({ "/u": { get: jsonRes({ oneOf: [
      { type: "object", required: ["a"], properties: { a: { type: "string" } } },
      { type: "object", required: ["b"], properties: { b: { type: "number" } } },
    ] }) } }));
    const root = r.endpoints[0].schema.root;
    expect(isExpected(root.children.a, root.seen)).toBe(false);
    expect(isExpected(root.children.b, root.seen)).toBe(false);
    expect(root.declaredAlternatives).toBe(2);
  });

  it("should survive a circular ref instead of hanging", () => {
    const r = parseSpec(doc(
      { "/u": { get: jsonRes({ $ref: "#/components/schemas/Node" }) } },
      { schemas: { Node: { type: "object", required: ["child"], properties: { child: { $ref: "#/components/schemas/Node" } } } } },
    ));
    expect(r.endpoints).toHaveLength(1);
  });

  it("should ignore unresolvable and external refs", () => {
    const r = parseSpec(doc({ "/u": { get: jsonRes({ type: "object", required: ["a", "b"], properties: {
      a: { $ref: "#/components/schemas/Missing" },
      b: { $ref: "https://elsewhere/schema.json" },
    } }) } }));
    expect(r.endpoints[0].schema.root.children.a).toBeDefined();
  });
});

describe("diffSpecAgainstTraffic", () => {
  const spec = parseSpec(doc({
    "/users/{id}": { get: jsonRes(userSchema) },
    "/reports": { get: jsonRes({ type: "object", required: ["total"], properties: { total: { type: "integer" } } }) },
  })).endpoints;

  const observed = (overrides = {}) => ({
    id: "rest|h|GET|/users/{param}|2xx", origin: "https://h", label: "GET /users/{param}",
    kind: "rest", method: "GET", path: "/users/{param}", statusClass: "2xx",
    schema: schemaFromRepeated({ id: 1, name: "Ada", nickname: null, role: "admin", created: "2024-01-01T00:00:00Z", tags: ["x"], meta: { seen: 1.5 } }, 30),
    ...overrides,
  });

  it("should match a spec template to a normalized observed path", () => {
    const r = diffSpecAgainstTraffic(spec, [observed()]);
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0].signatureId).toBe("rest|h|GET|/users/{param}|2xx");
  });

  it("should report a conforming endpoint with no divergences", () => {
    const r = diffSpecAgainstTraffic(spec, [observed()]);
    expect(r.matched[0].divergences).toEqual([]);
    expect(r.summary.conforming).toBe(1);
  });

  it("should catch a type the spec got wrong", () => {
    const rec = observed({ schema: schemaFromRepeated({ id: "1", name: "Ada" }, 30) });
    const d = diffSpecAgainstTraffic(spec, [rec]).matched[0].divergences;
    expect(d.find((x) => x.path === "$.id")).toMatchObject({ kind: "type_mismatch", spec: "integer", observed: "string" });
  });

  it("should report a field the traffic sends but the spec never declares", () => {
    const rec = observed({ schema: schemaFromRepeated({ id: 1, name: "Ada", secretFlag: true }, 30) });
    const d = diffSpecAgainstTraffic(spec, [rec]).matched[0].divergences;
    expect(d.find((x) => x.path === "$.secretFlag")).toMatchObject({ kind: "undeclared_in_spec" });
  });

  it("should report a required field the spec declares but traffic never sends", () => {
    const rec = observed({ schema: schemaFromRepeated({ id: 1 }, 30) });
    const d = diffSpecAgainstTraffic(spec, [rec]).matched[0].divergences;
    expect(d.find((x) => x.path === "$.name")).toMatchObject({ kind: "declared_but_never_seen" });
  });

  it("should list endpoints only in the spec and only in traffic", () => {
    const extra = observed({ id: "rest|h|GET|/internal|2xx", label: "GET /internal", path: "/internal" });
    const r = diffSpecAgainstTraffic(spec, [observed(), extra]);
    expect(r.onlyInSpec.map((x) => x.label)).toEqual(["GET /reports"]);
    expect(r.onlyInTraffic.map((x) => x.label)).toEqual(["GET /internal"]);
    expect(r.summary).toMatchObject({ declared: 2, observed: 2, undocumented: 1, unimplemented: 1 });
  });

  it("should set aside non-REST endpoints an OpenAPI path item cannot describe", () => {
    const gql = { id: "gql|h|query|GetUser|2xx", label: "query GetUser", kind: "graphql", origin: "https://h", schema: schemaFromRepeated({ a: 1 }, 5) };
    const ws = { id: "ws|h|/s|in|type:tick", label: "WS ▾ /s · type:tick", kind: "websocket", origin: "https://h", schema: schemaFromRepeated({ a: 1 }, 5) };
    const r = diffSpecAgainstTraffic(spec, [observed(), gql, ws]);
    expect(r.skipped.map((s) => s.kind).sort()).toEqual(["graphql", "websocket"]);
    expect(r.onlyInTraffic).toEqual([]);
  });

  it("specKey should be stable and defaulted", () => {
    expect(specKey("GET", "/a", "2xx")).toBe("GET|/a|2xx");
    expect(specKey("GET", "/a")).toBe("GET|/a|2xx");
  });
});
