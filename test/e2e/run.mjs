#!/usr/bin/env node
// Loads the BUILT extension in a real Chromium and uses it: `npm run build` first.
// The one thing changed is the manifest's host permission, because the browser's
// own permission prompt cannot be clicked by automation.
//   node test/e2e/run.mjs            # standard and deep builds
//   node test/e2e/run.mjs standard   # one of them
/* global chrome */
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startSite } from "./site.mjs";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SHOTS = process.env.E2E_SCREENSHOTS;

async function until(what, check, ms = 10_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await check();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function launch(build, dir) {
  const ext = join(dir, "ext");
  await cp(join(root, "dist", build), ext, { recursive: true });
  const manifest = JSON.parse(await readFile(join(ext, "manifest.json"), "utf8"));
  await writeFile(join(ext, "manifest.json"), JSON.stringify({ ...manifest, host_permissions: ["http://127.0.0.1/*"] }));
  const context = await chromium.launchPersistentContext(join(dir, "profile"), {
    channel: process.env.E2E_CHROME ? undefined : "chromium", executablePath: process.env.E2E_CHROME || undefined, headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--silent-debugger-extension-api"],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15_000 });
  return { context, id: new URL(worker.url()).host };
}

async function scenario(build) {
  const deep = build === "extension-deep";
  const dir = await mkdtemp(join(tmpdir(), "telltale-e2e-"));
  const site = await startSite();
  const { context, id } = await launch(build, dir);
  const errors = [];
  try {
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(`page: ${e.message}`));
    await page.goto(site.origin);

    const ui = await context.newPage();
    ui.on("pageerror", (e) => errors.push(`ui: ${e.message}`));
    await ui.goto(`chrome-extension://${id}/ui/options.html`);
    const ask = (msg) => ui.evaluate((m) => chrome.runtime.sendMessage(m), msg);
    const tabId = await ui.evaluate(async (o) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(o)).id, site.origin);
    const panel = () => ask({ type: "tt:panelData", tabId });
    const labels = async () => (await panel()).endpoints.map((e) => e.label);
    const has = (text) => until(`endpoint ${text}`, async () => (await labels()).some((l) => l.includes(text)));

    assert.equal((await ask({ type: "tt:setEnabled", origin: site.origin, enabled: true })).needsReload, true);
    if (deep) {
      assert.deepEqual(await ask({ type: "tt:setTier2", origin: site.origin, enabled: true }), { ok: true });
      await until("debugger to attach", async () => (await panel()).tier2Attached);
    }
    await page.reload();

    await page.evaluate(async (api) => {
      for (let i = 0; i < 14; i++) await fetch("/api/users/7").then((r) => r.json());
      await fetch(new Request(`${api}/orders`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ qty: 1 }) }));
      await new Promise((done) => { const x = new XMLHttpRequest(); x.open("GET", "/api/xhr"); x.onload = done; x.send(); });
      await new Promise((done) => { const w = new Worker("/worker.js"); w.onmessage = done; });
      await new Promise((done) => { const ws = new WebSocket(location.origin.replace("http", "ws") + "/socket"); let n = 0; ws.onmessage = () => { if (++n === 2) done(); }; });
    }, site.api);

    await has("/api/users/{param}");
    await has(`${new URL(site.api).host}/orders`);
    await has("/api/xhr"); await has("/api/in-frame");
    await has("type:text-frame"); await has("type:bin");
    const orders = (await panel()).endpoints.find((e) => e.label.includes("/orders"));
    assert.ok(orders.hasRequestSchema, "a Request object's body should be learned");
    if (deep) await has("/api/in-worker");
    else assert.ok((await panel()).stats.uncaptured >= 1, "the web worker should be counted as a gap");
    const users = (await panel()).endpoints.find((e) => e.label.includes("/api/users"));
    assert.equal(users.observations, 14, "each response should be counted exactly once");

    const { rec } = await ask({ type: "tt:schema", signatureId: users.id });
    assert.ok(!/admin/.test(JSON.stringify(rec)), "shapes-only mode must not store values");

    // The page was watching for the private channel the whole time.
    const leaks = await page.evaluate(() => window.leaks);
    assert.deepEqual(leaks.filter((l) => /tt-|shape|users/.test(l)), [], "observations must be invisible to the page");

    site.state.broken = true;
    await page.evaluate(() => fetch("/api/users/7").then((r) => r.json()));
    const drifts = await until("drift", async () => { const d = (await panel()).drifts; return d.length >= 3 && d; });
    assert.deepEqual(drifts.map((d) => `${d.type} ${d.path}`).sort(),
      ["first_null $.tags[].note", "new_enum_value $.role", "type_changed $.id"]);

    await checkUI(context, id, tabId, build, errors);
    assert.deepEqual(errors, []);
    console.log(`✓ ${build}`);
  } finally {
    await context.close();
    site.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function checkUI(context, id, tabId, build, errors) {
  const view = await context.newPage();
  view.on("pageerror", (e) => errors.push(`panel: ${e.message}`));
  view.on("console", (m) => { if (m.type() === "error") errors.push(`panel console: ${m.text()}`); });
  await view.setViewportSize({ width: 400, height: 820 });
  await view.goto(`chrome-extension://${id}/ui/sidepanel.html?tabId=${tabId}`);
  const shot = (name) => SHOTS && view.screenshot({ path: join(SHOTS, `${build}-${name}.png`) });
  await view.fill("#epSearch", "users");
  assert.equal(await view.locator("#view-endpoints .ep-row").count(), 1);
  await shot("endpoints");
  await view.click("#view-endpoints .ep-row");
  await view.locator("#exportcode", { hasText: "export interface" }).waitFor();
  await shot("export");
  await view.click('[data-view="drift"]');
  await shot("drift");
  await view.click(".drift .top");
  await shot("diff");
  await view.click('[data-view="stores"]');
  await view.setInputFiles("#specFile", { name: "api.yaml", mimeType: "application/yaml", buffer: Buffer.from(`openapi: 3.0.0
info: { title: E2E }
paths:
  /api/users/{id}:
    get:
      responses:
        "200":
          content: { application/json: { schema: { type: object, required: [id, email], properties: { id: { type: integer }, email: { type: string } } } } }
`) });
  await view.locator("#view-spec", { hasText: "declared but never seen" }).waitFor();
  await shot("spec");
  await view.goto(`chrome-extension://${id}/ui/options.html`);
  await view.setViewportSize({ width: 760, height: 900 });
  await view.locator("#originList .opt-row").first().waitFor();
  await shot("options");
}

const builds = process.argv.slice(2).length ? process.argv.slice(2).map((b) => (b === "deep" ? "extension-deep" : "extension"))
  : ["extension", "extension-deep"];
const results = await Promise.allSettled(builds.map(scenario));
for (const [i, r] of results.entries()) if (r.status === "rejected") console.error(`✗ ${builds[i]}:`, r.reason);
process.exit(results.some((r) => r.status === "rejected") ? 1 : 0);
