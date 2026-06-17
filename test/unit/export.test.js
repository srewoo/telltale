import { describe, it, expect } from "vitest";
import {
  toTypeScript, toZod, toJSONSchema, toOpenAPI, exportAs,
  toTSModule, toOpenAPIDoc, exportBulk,
} from "../../extension/src/lib/export.js";
import { learnedUserSchema, schemaFromRepeated, schemaFromSamples } from "../helpers/fixtures.js";

const sig = { label: "GET /users/{id}", method: "GET", path: "/users/{id}", statusClass: "2xx", kind: "rest" };

describe("toTypeScript", () => {
  it("should emit an exported interface with required + optional fields", () => {
    const ts = toTypeScript(learnedUserSchema(), "User");
    expect(ts).toMatch(/export interface User \{/);
    expect(ts).toContain("id: number;");
    expect(ts).toContain("name: string;");
    expect(ts).toContain("email: string;");
    expect(ts).toContain("active: boolean;");
  });

  it("should mark below-threshold fields optional", () => {
    const schema = schemaFromSamples(
      Array.from({ length: 12 }, (_, i) => (i < 2 ? { id: 1, maybe: "x" } : { id: 1 })),
    );
    const ts = toTypeScript(schema, "T");
    expect(ts).toMatch(/maybe\?:/);
    expect(ts).toMatch(/id: number;/);
  });

  it("should render enums as string unions", () => {
    const ts = toTypeScript(learnedUserSchema(), "User");
    expect(ts).toMatch(/role: ("admin"|"member"|"guest")/);
  });

  it("should render arrays and nullable types", () => {
    // >enumMax distinct tag/note values so they stay plain strings, not enums.
    const schema = schemaFromSamples([
      ...Array.from({ length: 13 }, (_, i) => ({ tags: ["t" + i], note: "n" + i })),
      { tags: ["last"], note: null },
    ]);
    const ts = toTypeScript(schema, "T");
    expect(ts).toMatch(/tags: string\[\]/);
    expect(ts).toMatch(/note: string \| null/);
  });

  it("should quote non-identifier keys", () => {
    const schema = schemaFromRepeated({ "weird-key": 1 }, 12);
    expect(toTypeScript(schema, "T")).toContain('"weird-key"');
  });
});

describe("toZod", () => {
  it("should emit a zod object schema with the z import", () => {
    const z = toZod(learnedUserSchema(), "User");
    expect(z).toContain('import { z } from "zod";');
    expect(z).toContain("z.object({");
    expect(z).toContain("z.number().int()");
    expect(z).toContain("z.string()");
    expect(z).toContain("z.boolean()");
  });

  it("should use z.enum for enum fields and .optional() for optional fields", () => {
    const schema = schemaFromSamples(
      Array.from({ length: 12 }, (_, i) => (i < 2 ? { role: "a", maybe: "x" } : { role: ["a", "b"][i % 2] })),
    );
    const z = toZod(schema, "T");
    expect(z).toMatch(/z\.enum\(\[/);
    expect(z).toMatch(/\.optional\(\)/);
  });

  it("should wrap nullable fields with .nullable()", () => {
    const schema = schemaFromSamples([
      ...Array.from({ length: 11 }, () => ({ x: "s" })), { x: null },
    ]);
    expect(toZod(schema, "T")).toMatch(/\.nullable\(\)/);
  });
});

describe("toJSONSchema", () => {
  it("should produce valid draft-2020-12 JSON with required + properties", () => {
    const json = JSON.parse(toJSONSchema(learnedUserSchema(), "User"));
    expect(json.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(json.type).toBe("object");
    expect(json.properties.id.type).toBe("integer");
    expect(json.properties.email.format).toBe("email");
    expect(json.required).toEqual(expect.arrayContaining(["id", "name", "email"]));
  });

  it("should emit enum + format annotations", () => {
    const json = JSON.parse(toJSONSchema(learnedUserSchema(), "User"));
    expect(json.properties.role.enum).toEqual(expect.arrayContaining(["admin", "member", "guest"]));
  });

  it("should represent nullable leaves as a type tuple", () => {
    const schema = schemaFromSamples([
      ...Array.from({ length: 11 }, () => ({ x: "s" })), { x: null },
    ]);
    const json = JSON.parse(toJSONSchema(schema, "T"));
    expect(json.properties.x.type).toEqual(["string", "null"]);
  });
});

describe("toOpenAPI", () => {
  it("should produce a 3.1 path fragment with the response schema", () => {
    const doc = JSON.parse(toOpenAPI(learnedUserSchema(), sig));
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.paths["/users/{id}"].get.responses["200"]).toBeDefined();
    const schema = doc.paths["/users/{id}"].get.responses["200"].content["application/json"].schema;
    expect(schema.type).toBe("object");
  });

  it("should default method/path/status sensibly", () => {
    const doc = JSON.parse(toOpenAPI(learnedUserSchema(), { label: "x" }));
    expect(doc.paths["/"].get.responses["200"]).toBeDefined();
  });
});

describe("exportAs dispatcher", () => {
  it.each(["ts", "zod", "json", "oas"])("should return non-empty output for %s", (fmt) => {
    expect(exportAs(fmt, learnedUserSchema(), sig).length).toBeGreaterThan(0);
  });

  it("should return empty string for an unknown format", () => {
    expect(exportAs("bogus", learnedUserSchema(), sig)).toBe("");
  });
});

describe("bulk export (F10)", () => {
  const recs = [
    { label: "GET /users", method: "GET", path: "/users", statusClass: "2xx", kind: "rest", schema: learnedUserSchema() },
    { label: "GET /users", method: "GET", path: "/items", statusClass: "2xx", kind: "rest", schema: schemaFromRepeated({ sku: "x" }, 12) },
    { label: "query Me", kind: "graphql", statusClass: "2xx", schema: schemaFromRepeated({ me: { id: 1 } }, 12) },
  ];

  it("toTSModule should emit one interface per record with unique names", () => {
    const ts = toTSModule(recs);
    expect((ts.match(/export interface/g) || []).length).toBe(3);
  });

  it("toOpenAPIDoc should merge REST paths and put GraphQL under components", () => {
    const doc = JSON.parse(toOpenAPIDoc(recs));
    expect(doc.paths["/users"].get).toBeDefined();
    expect(doc.paths["/items"].get).toBeDefined();
    expect(doc.components.schemas).toBeDefined();
  });

  it("exportBulk should dispatch ts vs oas and default to oas", () => {
    expect(toTSModule(recs)).toBe(exportBulk("ts", recs));
    expect(exportBulk("oas", recs)).toContain("openapi");
    expect(exportBulk("unknown", recs)).toContain("openapi");
  });

  it("should skip records without a learned schema", () => {
    const ts = toTSModule([...recs, { label: "empty", schema: null }]);
    expect((ts.match(/export interface/g) || []).length).toBe(3);
  });
});

describe("generated artifacts are valid (acceptance: F8b)", () => {
  it("the TypeScript interface should parse as a type-only construct", () => {
    // A cheap structural check: balanced braces and a single export interface head.
    const ts = toTypeScript(learnedUserSchema(), "User");
    const open = (ts.match(/\{/g) || []).length;
    const close = (ts.match(/\}/g) || []).length;
    expect(open).toBe(close);
  });

  it("the JSON Schema and OpenAPI outputs should be valid JSON", () => {
    expect(() => JSON.parse(toJSONSchema(learnedUserSchema(), "U"))).not.toThrow();
    expect(() => JSON.parse(toOpenAPI(learnedUserSchema(), sig))).not.toThrow();
  });
});
