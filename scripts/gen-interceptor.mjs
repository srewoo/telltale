#!/usr/bin/env node
// Telltale — generate extension/src/interceptor.js from interceptor.template.js.
//
// The MAIN-world interceptor is a classic script and cannot `import`, so the
// shape/gRPC logic it shares with the worker has to be textually present in the
// file. Hand-copying it means two implementations of the core drift primitive
// that can silently diverge — so the copy is generated instead, and
// `--check` fails the build (and a test) when the committed file is stale.
//
// Usage:
//   node scripts/gen-interceptor.mjs          # write extension/src/interceptor.js
//   node scripts/gen-interceptor.mjs --check  # exit 1 if the file is out of date
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(root, "extension", "src");
export const TEMPLATE = join(SRC, "interceptor.template.js");
export const OUTPUT = join(SRC, "interceptor.js");

const MARKER = /^([ \t]*)\/\* @telltale:inline ([^\s*]+) \*\/[ \t]*$/;

const HEADER = `// ╔══════════════════════════════════════════════════════════════════════════╗
// ║  GENERATED FILE — DO NOT EDIT.                                           ║
// ║  Source: extension/src/interceptor.template.js + the lib/ modules it     ║
// ║  inlines. Regenerate with: npm run gen                                   ║
// ╚══════════════════════════════════════════════════════════════════════════╝
`;

// Strip module syntax so the source can live inside the interceptor's IIFE.
// Only the forms actually used by the inlined libs are handled, and anything
// unexpected is a hard error rather than a silent mistranslation.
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

function indent(text, pad) {
  return text.split("\n").map((l) => (l.length ? pad + l : l)).join("\n");
}

export async function generate() {
  const template = await readFile(TEMPLATE, "utf8");
  const inlined = [];
  const lines = template.split("\n");
  const out = [];

  for (const line of lines) {
    const m = MARKER.exec(line);
    if (!m) { out.push(line); continue; }
    const [, pad, rel] = m;
    const source = await readFile(join(SRC, rel), "utf8");
    inlined.push(rel);
    out.push(`${pad}// ---- inlined from src/${rel} (generated) ----`);
    out.push(indent(toClassicScript(source.trimEnd(), rel), pad));
    out.push(`${pad}// ---- end src/${rel} ----`);
  }

  if (!inlined.length) throw new Error("template contains no @telltale:inline markers — refusing to generate");
  return { code: HEADER + out.join("\n"), inlined };
}

async function main() {
  const check = process.argv.includes("--check");
  const { code, inlined } = await generate();
  const existing = await readFile(OUTPUT, "utf8").catch(() => null);

  if (check) {
    if (existing === code) {
      console.log(`✓ interceptor.js is up to date (inlines: ${inlined.join(", ")})`);
      return;
    }
    console.error("✗ extension/src/interceptor.js is STALE.");
    console.error("  The template or an inlined lib changed. Run: npm run gen");
    process.exit(1);
  }

  if (existing === code) {
    console.log(`✓ interceptor.js already current (inlines: ${inlined.join(", ")})`);
    return;
  }
  await writeFile(OUTPUT, code, "utf8");
  console.log(`✓ wrote extension/src/interceptor.js (inlines: ${inlined.join(", ")})`);
}

// Only run as a CLI; the test suite imports generate() directly.
if (process.argv[1] && process.argv[1].endsWith("gen-interceptor.mjs")) {
  main().catch((err) => { console.error(`✗ ${err.message}`); process.exit(1); });
}
