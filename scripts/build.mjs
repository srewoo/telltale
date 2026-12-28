#!/usr/bin/env node
// Telltale build — produce Chrome Web Store-ready zips of the extension/ folder.
// Validates the manifest, copies the shippable tree into dist/, and zips it.
//
// THREE VARIANTS. Two are for Chromium, because `debugger` cannot be an optional permission and is
// far and away the scariest thing in the install prompt:
//
//   standard  — extension/manifest.json as committed. No `debugger`, no declared
//               host permissions, no declared content scripts. Tier-1 capture is
//               registered at runtime per origin the user opts into.
//   deep      — the same tree plus `debugger`, for engineers who need Tier-2
//               (service-worker/SSE/streaming/opaque bodies, pre-injection
//               sockets) and accept Chrome's debugging banner.
//   firefox   — the standard tree with Firefox's sidebar and background-script
//               manifest keys. Experimental.
//
// Usage:
//   node scripts/build.mjs              # all variants
//   node scripts/build.mjs --standard   # standard only
//   node scripts/build.mjs --deep       # deep only
//   node scripts/build.mjs --firefox    # firefox only
import { createWriteStream } from "node:fs";
import { mkdir, rm, readFile, writeFile, cp, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ZipArchive } from "archiver";
import { staleArtifacts } from "./gen-interceptor.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(root, "extension");
const DIST = join(root, "dist");

// Files/dirs that must never ship in the store package. The interceptor
// TEMPLATE is build input, not shippable code — only the generated
// interceptor.js belongs in the zip.
const EXCLUDE = new Set(["test-fixture.html", "interceptor.template.js", "content.template.js", ".DS_Store"]);

async function readManifest() {
  const raw = await readFile(join(SRC, "manifest.json"), "utf8");
  let manifest;
  try { manifest = JSON.parse(raw); }
  catch (e) { throw new Error(`manifest.json is not valid JSON: ${e.message}`, { cause: e }); }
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
    const archive = new ZipArchive({ zlib: { level: 9 } });
    output.on("close", () => resolve(archive.pointer()));
    archive.on("warning", (err) => { if (err.code !== "ENOENT") reject(err); });
    archive.on("error", reject);
    archive.pipe(output);
    archive.directory(srcDir, false);
    archive.finalize();
  });
}

// Shipping a stale interceptor would ship shape logic that disagrees with the
// worker's — the one divergence this codebase cannot tolerate.
async function assertInterceptorFresh() {
  const stale = await staleArtifacts();
  if (stale.length) throw new Error(`stale generated files — run \`npm run gen\` first:\n  - ${stale.map((a) => a.output).join("\n  - ")}`);
}

// Firefox runs MV3 backgrounds as scripts and has a sidebar instead of a side
// panel; everything else in the manifest is shared.
function firefoxManifest(m) {
  const { minimum_chrome_version: _min, options_page, background, permissions, ...rest } = m;
  return {
    ...rest,
    permissions: permissions.filter((p) => p !== "sidePanel"),
    background: { scripts: [background.service_worker], type: "module" },
    options_ui: { page: options_page, open_in_tab: true },
    sidebar_action: { default_title: "Telltale", default_panel: "ui/sidepanel.html", default_icon: m.icons, open_at_install: false },
    browser_specific_settings: {
      gecko: { id: "telltale@srewoo", strict_min_version: "140.0", data_collection_permissions: { required: ["none"] } },
    },
  };
}

// The only difference between the packages. Keeping it as a declarative
// transform (rather than a second checked-in manifest) means the two can't drift.
export const VARIANTS = {
  standard: {
    dir: "extension",
    suffix: "",
    transform: (m) => m,
    note: "no debugger, no declared host access — Tier-1 registered per opted-in origin",
  },
  deep: {
    dir: "extension-deep",
    suffix: "-deep",
    transform: (m) => ({
      ...m,
      name: `${m.name} (Deep)`,
      permissions: [...m.permissions, "debugger"],
    }),
    note: "adds `debugger` for Tier-2 deep capture; shows Chrome's debugging banner",
  },
  firefox: { dir: "extension-firefox", suffix: "-firefox", transform: firefoxManifest, note: "experimental Firefox build, no Deep Capture" },
};

export function assertVariantInvariants(manifest) {
  // These are the properties that make the install prompt small. If a future
  // edit reintroduces any of them, the build should fail rather than quietly
  // ship a scarier package.
  const problems = [];
  if (manifest.permissions?.includes("debugger")) {
    problems.push("`debugger` must not be in the standard manifest — it ships only in the deep variant.");
  }
  if (manifest.host_permissions?.length) {
    problems.push("host_permissions must stay empty — site access is requested per origin at runtime.");
  }
  if (manifest.content_scripts?.length) {
    problems.push("content_scripts must not be declared — they are registered per origin via chrome.scripting.");
  }
  if (!manifest.permissions?.includes("scripting")) {
    problems.push("`scripting` is required for runtime content-script registration.");
  }
  return problems;
}

async function buildVariant(name, manifest) {
  const v = VARIANTS[name];
  const pkgDir = join(DIST, v.dir);
  await mkdir(pkgDir, { recursive: true });

  // Copy the extension tree, skipping excluded files.
  await cp(SRC, pkgDir, {
    recursive: true,
    filter: (src) => !EXCLUDE.has(src.split("/").pop()),
  });
  const out = v.transform(manifest);
  await writeFile(join(pkgDir, "manifest.json"), `${JSON.stringify(out, null, 2)}\n`, "utf8");

  const zipName = `telltale${v.suffix}-v${manifest.version}.zip`;
  const zipPath = join(DIST, zipName);
  const bytes = await zipDir(pkgDir, zipPath);
  console.log(`✓ Built ${zipName} (${(bytes / 1024).toFixed(1)} KB) — ${v.note}`);
  console.log(`    permissions: ${out.permissions.join(", ")}`);
  return zipPath;
}

async function main() {
  const manifest = await readManifest();
  await validateAssets(manifest);
  await assertInterceptorFresh();

  const problems = assertVariantInvariants(manifest);
  if (problems.length) {
    throw new Error(`manifest violates the least-privilege invariants:\n  - ${problems.join("\n  - ")}`);
  }

  const only = process.argv.includes("--standard") ? ["standard"]
    : process.argv.includes("--deep") ? ["deep"]
    : process.argv.includes("--firefox") ? ["firefox"]
    : ["standard", "deep", "firefox"];

  await rm(DIST, { recursive: true, force: true });
  for (const name of only) await buildVariant(name, manifest);

  console.log(`  source : ${SRC}`);
  console.log(`  output : ${DIST}`);
  console.log(`  upload the standard zip at https://chrome.google.com/webstore/devconsole`);
  console.log(`  (list the deep zip as a separate item — its debugger permission needs its own justification)`);
}

// Only run as a CLI; tests import the helpers directly.
if (process.argv[1] && process.argv[1].endsWith("build.mjs")) {
  main().catch((err) => {
    console.error(`✗ build failed: ${err.message}`);
    process.exit(1);
  });
}
