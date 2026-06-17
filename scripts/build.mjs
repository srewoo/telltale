#!/usr/bin/env node
// Telltale build — produce a Chrome Web Store-ready zip of the extension/ folder.
// Validates the manifest, copies the shippable tree into dist/, and zips it.
//
// Usage: node scripts/build.mjs
import { createWriteStream } from "node:fs";
import { mkdir, rm, readFile, cp, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import archiver from "archiver";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(root, "extension");
const DIST = join(root, "dist");

// Files/dirs that must never ship in the store package.
const EXCLUDE = new Set(["test-fixture.html"]);

async function readManifest() {
  const raw = await readFile(join(SRC, "manifest.json"), "utf8");
  let manifest;
  try { manifest = JSON.parse(raw); }
  catch (e) { throw new Error(`manifest.json is not valid JSON: ${e.message}`); }
  for (const key of ["manifest_version", "name", "version"]) {
    if (manifest[key] == null) throw new Error(`manifest.json missing required key: ${key}`);
  }
  if (manifest.manifest_version !== 3) throw new Error("Telltale targets Manifest V3 (manifest_version must be 3).");
  return manifest;
}

async function validateAssets(manifest) {
  // Sanity-check that every file the manifest points at exists.
  const refs = [];
  if (manifest.background?.service_worker) refs.push(manifest.background.service_worker);
  if (manifest.options_page) refs.push(manifest.options_page);
  if (manifest.action?.default_popup) refs.push(manifest.action.default_popup);
  for (const cs of manifest.content_scripts || []) refs.push(...(cs.js || []));
  for (const icon of Object.values(manifest.icons || {})) refs.push(icon);

  const missing = [];
  for (const ref of refs) {
    try { await stat(join(SRC, ref)); }
    catch { missing.push(ref); }
  }
  if (missing.length) throw new Error(`manifest references missing files:\n  - ${missing.join("\n  - ")}`);
}

function zipDir(srcDir, outFile) {
  return new Promise((resolve, reject) => {
    const output = createWriteStream(outFile);
    const archive = archiver("zip", { zlib: { level: 9 } });
    output.on("close", () => resolve(archive.pointer()));
    archive.on("warning", (err) => { if (err.code !== "ENOENT") reject(err); });
    archive.on("error", reject);
    archive.pipe(output);
    archive.directory(srcDir, false);
    archive.finalize();
  });
}

async function main() {
  const manifest = await readManifest();
  await validateAssets(manifest);

  await rm(DIST, { recursive: true, force: true });
  const pkgDir = join(DIST, "extension");
  await mkdir(pkgDir, { recursive: true });

  // Copy the extension tree, skipping excluded files.
  await cp(SRC, pkgDir, {
    recursive: true,
    filter: (src) => !EXCLUDE.has(src.split("/").pop()),
  });

  const zipName = `telltale-v${manifest.version}.zip`;
  const zipPath = join(DIST, zipName);
  const bytes = await zipDir(pkgDir, zipPath);

  const kb = (bytes / 1024).toFixed(1);
  console.log(`✓ Built ${zipName} (${kb} KB)`);
  console.log(`  source : ${SRC}`);
  console.log(`  staged : ${pkgDir}`);
  console.log(`  zip    : ${zipPath}`);
  console.log(`  upload this zip at https://chrome.google.com/webstore/devconsole`);
}

main().catch((err) => {
  console.error(`✗ build failed: ${err.message}`);
  process.exit(1);
});
