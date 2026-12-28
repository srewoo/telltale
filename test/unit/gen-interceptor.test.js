// @vitest-environment node
// The interceptor is generated because a MAIN-world classic script can't import
// the shape logic it shares with the worker. These tests are the tripwire: if a
// lib changes and nobody regenerates, the suite fails here rather than silently
// shipping two divergent implementations of the core drift primitive.
import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { generate, toClassicScript, OUTPUT, TEMPLATE } from "../../scripts/gen-interceptor.mjs";

describe("interceptor codegen", () => {
  it("the committed interceptor.js must match what the template generates", async () => {
    const { code } = await generate();
    const onDisk = await readFile(OUTPUT, "utf8");
    expect(onDisk).toBe(code);   // ← if this fails, run `npm run gen`
  });

  it("should inline every shared lib", async () => {
    const { inlined } = await generate();
    expect(inlined).toEqual(["lib/shape.js", "lib/grpc.js", "lib/binary.js"]);
  });

  it("the generated file should be marked as generated", async () => {
    const onDisk = await readFile(OUTPUT, "utf8");
    expect(onDisk).toMatch(/GENERATED FILE — DO NOT EDIT/);
  });

  it("the generated file should carry no module syntax", async () => {
    const { code } = await generate();
    const body = code.split("\n").filter((l) => !l.trim().startsWith("//"));
    expect(body.some((l) => /^\s*export\s/.test(l))).toBe(false);
    expect(body.some((l) => /^\s*import\s/.test(l))).toBe(false);
  });

  it("the template itself should contain no shape implementation", async () => {
    // The point of the template is that the logic lives in lib/ only.
    const template = await readFile(TEMPLATE, "utf8");
    expect(template).not.toMatch(/function buildShape/);
    expect(template).toMatch(/@telltale:inline lib\/shape\.js/);
  });

  it("the generated file should actually contain the shared implementations", async () => {
    const { code } = await generate();
    expect(code).toMatch(/function buildShape/);
    expect(code).toMatch(/function protoShape/);
  });
});

describe("toClassicScript", () => {
  it("should strip export keywords while preserving indentation", () => {
    expect(toClassicScript("export const a = 1;\nexport function f() {}", "x.js"))
      .toBe("const a = 1;\nfunction f() {}");
    expect(toClassicScript("  export const a = 1;", "x.js")).toBe("  const a = 1;");
  });

  it("should leave non-module lines untouched", () => {
    const src = "// a comment mentioning export\nconst exported = 1;";
    expect(toClassicScript(src, "x.js")).toBe(src);
  });

  it("should refuse to mistranslate module forms it can't handle", () => {
    expect(() => toClassicScript('import x from "y";', "x.js")).toThrow(/must not import/);
    expect(() => toClassicScript("export default foo;", "x.js")).toThrow(/unsupported export/);
    expect(() => toClassicScript('export * from "y";', "x.js")).toThrow(/unsupported export/);
    expect(() => toClassicScript("export { a, b };", "x.js")).toThrow(/re-export/);
  });
});
