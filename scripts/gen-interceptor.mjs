#!/usr/bin/env node
// Telltale — generate the page-side scripts and vendor the YAML parser.
//
// Content scripts are classic scripts and cannot `import`, so the shape logic
// they share with the worker has to be textually present. Hand-copying it means
// implementations of the core drift primitive that can silently diverge — so
// the copies are generated instead, and `--check` fails the build (and a test)
// when a committed file is stale.
//
// Usage:
//   node scripts/gen-interceptor.mjs          # write the generated files
//   node scripts/gen-interceptor.mjs --check  # exit 1 if any is out of date
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, basename } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(root, "extension", "src");
export const TEMPLATE = join(SRC, "interceptor.template.js");
export const OUTPUT = join(SRC, "interceptor.js");
const PAGE_SCRIPTS = [
  { template: TEMPLATE, output: OUTPUT },
  { template: join(SRC, "content.template.js"), output: join(SRC, "content.js") },
];
const VENDORED = { from: join(root, "node_modules", "js-yaml", "dist", "js-yaml.mjs"),
  license: join(root, "node_modules", "js-yaml", "LICENSE"),
  meta: join(root, "node_modules", "js-yaml", "package.json"), output: join(SRC, "vendor", "js-yaml.js") };

const MARKER = /^([ \t]*)\/\* @telltale:inline ([^\s*]+) \*\/[ \t]*$/;

const header = (template) => `// GENERATED FILE — DO NOT EDIT.
// Source: extension/src/${basename(template)} + the lib/ modules it inlines.
// Regenerate with: npm run gen
`;

// Strip module syntax so the source can live inside the script's IIFE. Only the
// forms actually used by the inlined libs are handled, and anything unexpected
// is a hard error rather than a silent mistranslation.
export function toClassicScript(source, relPath) {
  const out = [];
  for (const line of source.split("\n")) {
    if (/^\s*import\s/.test(line)) {
      throw new Error(`${relPath}: inlined lib must not import (found: ${line.trim()})`);
    }
    if (/^\s*export\s+(default|\*)/.test(line)) {
      throw new Error(`${relPath}: unsupported export form (found: ${line.trim()})`);
    }
    if (/^\s*export\s*\{/.test(line)) {
      throw new Error(`${relPath}: re-export blocks are not supported (found: ${line.trim()})`);
    }
    out.push(line.replace(/^(\s*)export\s+/, "$1"));
  }
  return out.join("\n");
}

const indent = (text, pad) => text.split("\n").map((l) => (l.length ? pad + l : l)).join("\n");

export async function generate(templatePath = TEMPLATE) {
  const template = await readFile(templatePath, "utf8");
  const inlined = [], out = [];
  for (const line of template.split("\n")) {
    const m = MARKER.exec(line);
    if (!m) { out.push(line); continue; }
    const [, pad, rel] = m;
    const source = await readFile(join(SRC, rel), "utf8");
    inlined.push(rel);
    // Covered through lib/; counting the copy again would misstate coverage.
    out.push(`${pad}// ---- inlined from src/${rel} (generated) ----`, `${pad}/* v8 ignore start */`);
    out.push(indent(toClassicScript(source.trimEnd(), rel), pad));
    out.push(`${pad}/* v8 ignore stop */`, `${pad}// ---- end src/${rel} ----`);
  }
  if (!inlined.length) throw new Error("template contains no @telltale:inline markers — refusing to generate");
  return { code: header(templatePath) + out.join("\n"), inlined };
}

async function vendorYaml() {
  const [code, license, meta] = await Promise.all(
    [VENDORED.from, VENDORED.license, VENDORED.meta].map((f) => readFile(f, "utf8")));
  const body = code.replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n");
  return `/*! js-yaml ${JSON.parse(meta).version} — vendored unmodified by \`npm run gen\`.\n\n${license.trim()}\n*/\n${body}`;
}

/** Every generated file with the content it should have. */
export async function artifacts() {
  const pages = await Promise.all(PAGE_SCRIPTS.map(async ({ template, output }) =>
    ({ output, code: (await generate(template)).code })));
  return [...pages, { output: VENDORED.output, code: await vendorYaml() }];
}

export async function staleArtifacts() {
  const stale = [];
  for (const a of await artifacts()) {
    if ((await readFile(a.output, "utf8").catch(() => null)) !== a.code) stale.push(a);
  }
  return stale;
}

async function main() {
  const stale = await staleArtifacts();
  if (!stale.length) { console.log("✓ generated files are up to date"); return; }
  const names = stale.map((a) => a.output.slice(root.length + 1));
  if (process.argv.includes("--check")) {
    console.error(`✗ STALE: ${names.join(", ")}\n  A template, an inlined lib or js-yaml changed. Run: npm run gen`);
    process.exit(1);
  }
  for (const a of stale) {
    await mkdir(dirname(a.output), { recursive: true });
    await writeFile(a.output, a.code, "utf8");
  }
  console.log(`✓ wrote ${names.join(", ")}`);
}

// Only run as a CLI; the test suite imports the helpers directly.
if (process.argv[1]?.endsWith("gen-interceptor.mjs")) {
  main().catch((err) => { console.error(`✗ ${err.message}`); process.exit(1); });
}
