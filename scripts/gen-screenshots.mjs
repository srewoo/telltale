#!/usr/bin/env node
// Generate Chrome Web Store screenshots (1280×800) as branded mockups of
// Telltale's side panel. These are deterministic SVG renders of the real UI
// (dark theme tokens, glyphs, fonts and accent from extension/ui/styles.css),
// composed on a captioned promo canvas — reproducible via `npm run screenshots`.
//
// Usage: node scripts/gen-screenshots.mjs
import { Resvg } from "@resvg/resvg-js";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const STORE = join(root, "store");
mkdirSync(STORE, { recursive: true });

const W = 1280, H = 800;
// Dark-theme tokens (extension/ui/styles.css, [data-theme="dark"]).
const D = {
  bg: "#1C1A17", surface: "#252220", sunken: "#15130F", border: "#34302B",
  borderS: "#4A443C", text: "#ECE6DB", t2: "#ADA493", muted: "#7C7264",
  accent: "#D77A4E", hi: "#E08A72", hiBg: "#3A241E", md: "#D7A24E", mdBg: "#352A16",
  lo: "#A3B884", loBg: "#262C1B", dNull: "#7FA8C4",
};
const SANS = "Inter,'Helvetica Neue',Helvetica,Arial,sans-serif";
const MONO = "'SF Mono','Menlo','DejaVu Sans Mono',Consolas,monospace";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const rect = (x, y, w, h, r, fill, extra = "") => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" ${extra}/>`;
function txt(x, y, size, s, fill, o = {}) {
  const { w = 450, anchor = "start", mono = false, op = 1, ls = 0 } = o;
  return `<text x="${x}" y="${y}" font-family="${mono ? MONO : SANS}" font-weight="${w}" font-size="${size}" fill="${fill}" fill-opacity="${op}" text-anchor="${anchor}" letter-spacing="${ls}">${esc(s)}</text>`;
}

// The drift mark (contract baseline diverging into an alert dot), 128 box.
function mark(scale, tx, ty) {
  const C = "#F7F4EF";
  return `<g transform="translate(${tx} ${ty}) scale(${scale})">
    <defs><linearGradient id="mk" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#C16A43"/><stop offset="1" stop-color="#9C4724"/></linearGradient></defs>
    <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#mk)"/>
    <path d="M34 86 H94" stroke="${C}" stroke-opacity="0.4" stroke-width="5" stroke-linecap="round" stroke-dasharray="2 9"/>
    <path d="M34 86 H66 L96 48" stroke="${C}" stroke-width="10" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="96" cy="48" r="10.5" fill="${C}" stroke="#9C4724" stroke-width="4"/></g>`;
}

// Panel geometry on the right; caption on the left.
const PX = 748, PW = 468, PY = 48, PH = 704, PAD = 22;
const IX = PX + PAD;

function caption(headline, sub, lines) {
  const x = 80;
  let body = mark(0.34, x, 92);
  body += txt(x + 52, 132, 27, "Telltale", D ? "#2B2622" : "", { w: 700 });
  // headline (supports 2 lines via \n)
  const hl = headline.split("\n");
  hl.forEach((l, i) => { body += txt(x, 300 + i * 58, 46, l, "#2B2622", { w: 700 }); });
  body += txt(x, 300 + hl.length * 58 + 18, 22, sub, "#6B6358", { w: 500 });
  // feature bullets
  (lines || []).forEach((l, i) => {
    body += `<circle cx="${x + 6}" cy="${470 + i * 40 - 5}" r="3.5" fill="#B5552E"/>`;
    body += txt(x + 22, 470 + i * 40, 17.5, l, "#3E3833", { w: 500 });
  });
  return body;
}

function panelBg() {
  return `<rect x="${PX}" y="${PY}" width="${PW}" height="${PH}" rx="22" fill="${D.bg}" stroke="${D.border}"/>`;
}

function header(origin) {
  let s = "";
  s += `<circle cx="${IX + 5}" cy="${PY + 34}" r="5" fill="${D.accent}"/>`;
  s += txt(IX + 18, PY + 39, 14.5, origin, D.text, { w: 600, mono: true });
  ["⏸", "◐", "⚙"].forEach((g, i) => { s += txt(PX + PW - 30 - i * 30, PY + 39, 16, g, D.t2); });
  return s;
}

function tabs(active, badge, epCount) {
  const y = PY + 78;
  let s = `<line x1="${PX}" y1="${y + 18}" x2="${PX + PW}" y2="${y + 18}" stroke="${D.border}"/>`;
  const items = [["Drift", "drift"], ["Endpoints", "endpoints"], ["Stores", "stores"]];
  let tx = IX;
  for (const [label, key] of items) {
    const on = key === active;
    s += txt(tx, y, 14.5, label, on ? D.text : D.t2, { w: on ? 600 : 450 });
    const wlabel = label.length * 8.6 + 8;
    if (key === "drift" && badge != null) {
      s += rect(tx + wlabel, y - 13, 26, 18, 9, D.accent);
      s += txt(tx + wlabel + 13, y, 11.5, String(badge), "#1C1A17", { w: 700, anchor: "middle" });
      tx += wlabel + 34;
    } else if (key === "endpoints" && epCount != null) {
      s += txt(tx + wlabel, y, 12.5, String(epCount), D.muted, { w: 600 });
      tx += wlabel + 30;
    } else { tx += wlabel + 8; }
    if (on) s += `<line x1="${IX + (items.findIndex((i) => i[1] === active) === 0 ? 0 : 0)}" y1="0" x2="0" y2="0" />`;
  }
  // active underline under "Drift"/first
  return s;
}

function driftCard(y, sev, label, summary, ctx) {
  const col = { high: D.hi, medium: D.md, low: D.lo }[sev];
  const bg = { high: D.hiBg, medium: D.mdBg, low: D.loBg }[sev];
  const glyph = { high: "▲", medium: "◆", low: "•" }[sev];
  let s = rect(IX, y, PW - PAD * 2, 78, 12, D.surface, `stroke="${D.border}"`);
  s += rect(IX, y, 4, 78, 2, col);
  s += txt(IX + 18, y + 26, 14, glyph, col);
  s += txt(IX + 38, y + 26, 13, label, D.text, { mono: true, w: 500 });
  s += txt(IX + (PW - PAD * 2) - 14, y + 26, 11.5, ctx.time, D.muted, { anchor: "end" });
  s += txt(IX + 18, y + 49, 13.5, summary, D.text, { w: 500 });
  s += txt(IX + 18, y + 68, 11.5, ctx.meta, D.muted);
  s += txt(IX + (PW - PAD * 2) - 14, y + 68, 11.5, "↗   ✓ noise", D.t2, { anchor: "end" });
  return s;
}

function seg(y, options, activeIdx) {
  const x = IX, w = PW - PAD * 2, n = options.length, gap = 3, pad = 3;
  const bw = (w - pad * 2 - gap * (n - 1)) / n;
  let s = rect(x, y, w, 34, 7, D.sunken);
  options.forEach((label, i) => {
    const bx = x + pad + i * (bw + gap);
    if (i === activeIdx) s += rect(bx, y + pad, bw, 28, 5, D.surface, `stroke="${D.border}"`);
    s += txt(bx + bw / 2, y + 22, 12.5, label, i === activeIdx ? D.text : D.t2, { anchor: "middle", w: i === activeIdx ? 600 : 450 });
  });
  return s;
}

// ---- Screen 1: drift feed + priority filter -------------------------------
function screenDrift() {
  let p = panelBg() + header("app.acme.com") + tabs("drift", 51, 102);
  let y = PY + 116;
  p += txt(IX, y, 12, "OPEN DRIFT", D.muted, { w: 600, ls: 1.5 });
  p += rect(PX + PW - 96, y - 18, 74, 26, 7, D.surface, `stroke="${D.border}"`);
  p += txt(PX + PW - 59, y, 12.5, "Clear all", D.t2, { anchor: "middle" });
  y += 18;
  p += seg(y, ["All 51", "▲ 22", "◆ 18", "• 11"], 0);
  y += 50;
  p += driftCard(y, "high", "GET /users/{id}", "type changed · id   integer → string", { time: "2m", meta: "conf 95% · seen 142×" }); y += 90;
  p += driftCard(y, "high", "POST /orders", "field removed · total", { time: "5m", meta: "conf 91% · seen 88×" }); y += 90;
  p += driftCard(y, "medium", "GET /cart", "first null · coupon", { time: "12m", meta: "conf 90% · seen 60×" }); y += 90;
  p += driftCard(y, "low", "GET /products", "new field · rating", { time: "18m", meta: "additive" }); y += 90;
  return caption("Catch contract drift\nthe moment it lands", "Confidence-gated alerts — it won't cry wolf.",
    ["Filter the feed by priority", "Type change · field removed · first null", "One-click ‘mark as noise’ to tune it"]) + p;
}

// ---- Screen 2: diff hero ---------------------------------------------------
function codeBlock(x, y, w, lines) {
  const lh = 26; let s = rect(x, y, w, lines.length * lh + 16, 10, D.sunken);
  lines.forEach((ln, i) => {
    const ly = y + 24 + i * lh;
    const col = ln.c || D.t2;
    if (ln.hl) s += rect(x, ly - 17, w, lh, 0, ln.hlBg || D.hiBg, `opacity="0.6"`);
    s += txt(x + 14, ly, 13.5, ln.t, col, { mono: true });
  });
  return s;
}
function screenDiff() {
  let p = panelBg() + header("app.acme.com") + tabs("drift", 51, 102);
  let y = PY + 116;
  p += txt(IX, y, 14, "‹ Back", D.t2, { w: 500 });
  p += rect(IX + 70, y - 15, 70, 22, 11, D.hiBg);
  p += txt(IX + 105, y, 12.5, "▲ high", D.hi, { anchor: "middle", w: 600 });
  p += txt(IX + 156, y, 12.5, "GET /users/{id}", D.text, { mono: true });
  y += 30;
  p += txt(IX, y, 12.5, "path: user ▸ id", D.muted, { mono: true });
  y += 26;
  const colW = (PW - PAD * 2 - 14) / 2;
  p += txt(IX, y, 11.5, "WAS · seen 142×", D.muted, { w: 600, ls: 0.5 });
  p += txt(IX + colW + 14, y, 11.5, "NOW · 2m", D.muted, { w: 600, ls: 0.5 });
  y += 12;
  p += codeBlock(IX, y, colW, [
    { t: "{" }, { t: "  ⋯ unchanged ⋯" },
    { t: "  id: 8842", c: D.t2, hl: true, hlBg: "#2A2520" }, { t: "}" },
  ]);
  p += codeBlock(IX + colW + 14, y, colW, [
    { t: "{" }, { t: "  ⋯ unchanged ⋯" },
    { t: "~ id: \"8842\"", c: D.md, hl: true, hlBg: D.mdBg }, { t: "}" },
  ]);
  y += 4 * 26 + 16 + 22;
  p += txt(IX, y, 12, "−  removed     ~  type     ⌀  nullable     +  new", D.muted);
  y += 30;
  ["✓ Mark noise", "↗ Share", "Ignore field", "Export type"].forEach((b, i) => {
    const bw = (PW - PAD * 2 - 10) / 2, bx = IX + (i % 2) * (bw + 10), by = y + Math.floor(i / 2) * 44;
    p += rect(bx, by, bw, 34, 7, D.surface, `stroke="${D.border}"`);
    p += txt(bx + bw / 2, by + 22, 12.5, b, D.text, { anchor: "middle" });
  });
  return caption("The diff is the hero", "A readable before / after on every alert.",
    ["Field-level before / after view", "Severity + confidence on every event", "Share as Markdown into Slack or a PR"]) + p;
}

// ---- Screen 3: endpoints / learning ---------------------------------------
function epRow(y, meth, path, pct) {
  let s = txt(IX, y, 12.5, meth, D.accent, { mono: true, w: 600 });
  s += txt(IX + 56, y, 13, path, D.text, { mono: true });
  s += txt(PX + PW - PAD - 96, y, 12.5, pct + "%", D.t2, { anchor: "end" });
  s += rect(PX + PW - PAD - 84, y - 9, 84, 7, 3.5, D.sunken);
  s += rect(PX + PW - PAD - 84, y - 9, 84 * pct / 100, 7, 3.5, D.lo);
  return s;
}
function screenEndpoints() {
  let p = panelBg() + header("app.acme.com") + tabs("endpoints", 51, 102);
  let y = PY + 124;
  p += txt(IX, y, 18, "Learning this app’s API…", D.text, { w: 600 }); y += 28;
  p += txt(IX, y, 13.5, "84 of 102 endpoints confident", D.t2); y += 16;
  p += rect(IX, y, PW - PAD * 2, 8, 4, D.sunken);
  p += rect(IX, y, (PW - PAD * 2) * 0.82, 8, 4, D.lo); y += 26;
  p += txt(IX, y, 12.5, "15 building confidence (need ~10 samples) · ⓘ 3 seen too rarely", D.muted); y += 34;
  [["GET", "/users/{id}", 96], ["POST", "/orders", 92], ["GET", "/cart", 88], ["GET", "/products", 99], ["GET", "/catalog/{id}", 74], ["POST", "/auth/login", 90]].forEach(([m, pth, pc]) => { p += epRow(y, m, pth, pc); y += 36; });
  y += 8;
  p += rect(IX, y, 150, 36, 8, D.accent);
  p += txt(IX + 75, y + 23, 13, "⤓ Export a type", "#1C1A17", { anchor: "middle", w: 600 });
  y += 56;
  p += rect(IX, y, PW - PAD * 2, 40, 8, D.mdBg);
  p += txt(IX + 14, y + 25, 12.5, "⚠ 4 requests not captured — enable Deep Capture ▸", D.md);
  return caption("Learns your API from\nreal traffic — zero config", "No spec. No test harness. Install, browse, done.",
    ["Confidence bars per endpoint", "REST + GraphQL, keyed by operation", "Surfaces uncaptured requests, never silently"]) + p;
}

// ---- Screen 4: export ------------------------------------------------------
function screenExport() {
  let p = panelBg() + header("app.acme.com") + tabs("endpoints", 51, 102);
  let y = PY + 116;
  p += txt(IX, y, 15, "Export — ", D.text, { w: 500 });
  p += txt(IX + 78, y, 13, "GET /users/{id}", D.text, { mono: true });
  y += 22;
  p += seg(y, ["TypeScript", "Zod", "JSON", "OpenAPI"], 0);
  y += 46;
  p += txt(IX, y, 12, "✓ validated against 142 samples", D.lo); y += 18;
  p += codeBlock(IX, y, PW - PAD * 2, [
    { t: "export interface Users {", c: D.text },
    { t: "  id: number;", c: D.t2 },
    { t: "  name: string;", c: D.t2 },
    { t: "  email: string;", c: D.t2 },
    { t: "  role: \"admin\" | \"member\";", c: D.md },
    { t: "  active: boolean;", c: D.t2 },
    { t: "  createdAt: string;", c: D.t2 },
    { t: "}", c: D.text },
  ]);
  y += 8 * 26 + 16 + 26;
  ["⧉ Copy", "⤓ Download", "🕑 Timeline"].forEach((b, i) => {
    const bw = 120, bx = IX + i * (bw + 10);
    p += rect(bx, y, bw, 34, 7, i === 0 ? D.accent : D.surface, i === 0 ? "" : `stroke="${D.border}"`);
    p += txt(bx + bw / 2, y + 22, 12.5, b, i === 0 ? "#1C1A17" : D.text, { anchor: "middle", w: i === 0 ? 600 : 450 });
  });
  return caption("Export the types\nyou never wrote", "Turn the contract into artifacts you want.",
    ["TypeScript · Zod · JSON Schema · OpenAPI", "Every artifact validated against samples", "Copy, download, or bulk-export an origin"]) + p;
}

// ---- Screen 5: cross-environment diff (light options card) -----------------
function screenEnvDiff() {
  // light card
  const CX = 700, CW = 512, CY = 120, CH = 560, cpad = 28;
  const L = { surf: "#FCFAF6", border: "#E2DACD", text: "#2B2622", t2: "#6B6358", muted: "#9A9082", accent: "#9C4724", sunken: "#EFEAE1" };
  let p = rect(CX, CY, CW, CH, 12, L.surf, `stroke="${L.border}"`);
  const ix = CX + cpad; let y = CY + 44;
  p += txt(ix, y, 17, "Compare environments", L.text, { w: 600 }); y += 26;
  p += txt(ix, y, 13, "Diff the learned contract between two origins.", L.t2); y += 30;
  // selects
  p += rect(ix, y, 200, 34, 7, "#fff", `stroke="${L.border}"`);
  p += txt(ix + 12, y + 22, 12.5, "prod · app.acme.com", L.text, { mono: true });
  p += txt(ix + 214, y + 22, 12.5, "vs", L.muted, { anchor: "middle" });
  p += rect(ix + 232, y, 200, 34, 7, "#fff", `stroke="${L.border}"`);
  p += txt(ix + 244, y + 22, 12.5, "staging · stg.acme.com", L.text, { mono: true });
  y += 54;
  const rowsData = [
    ["GET /users/{id} · role", "enum diff", "{admin,member} → {admin,member,owner}"],
    ["GET /orders · total", "type mismatch", "number → string"],
    ["GET /cart · coupon", "nullability", "non-null → nullable"],
    ["POST /checkout · taxRate", "only in staging", "added"],
  ];
  for (const [lbl, kind, delta] of rowsData) {
    p += rect(ix, y, CW - cpad * 2, 56, 8, "#fff", `stroke="${L.border}"`);
    p += txt(ix + 14, y + 23, 12.5, lbl, L.text, { mono: true });
    p += txt(ix + 14, y + 42, 11.5, kind, L.muted);
    p += txt(ix + CW - cpad * 2 - 14, y + 33, 11.5, delta, L.accent, { anchor: "end", mono: true });
    y += 66;
  }
  return caption("Diff prod vs staging\ncontracts", "Tag origins and see where they diverge.",
    ["Fields only in one environment", "Type, nullability & enum differences", "Local-first — nothing leaves your device"]) + p;
}

const SCREENS = [
  ["screenshot-1-drift-1280x800.png", screenDrift],
  ["screenshot-2-diff-1280x800.png", screenDiff],
  ["screenshot-3-endpoints-1280x800.png", screenEndpoints],
  ["screenshot-4-export-1280x800.png", screenExport],
  ["screenshot-5-envdiff-1280x800.png", screenEnvDiff],
];

function page(inner) {
  return `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
  <defs><linearGradient id="pg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F7F4EF"/><stop offset="1" stop-color="#EFEAE1"/></linearGradient></defs>
  <rect width="${W}" height="${H}" fill="url(#pg)"/>
  ${inner}
</svg>`;
}

console.log("Generating Web Store screenshots (1280×800)…");
for (const [name, fn] of SCREENS) {
  const svg = page(fn());
  const r = new Resvg(svg, { fitTo: { mode: "width", value: W }, font: { loadSystemFonts: true } });
  writeFileSync(join(STORE, name), r.render().asPng());
  console.log(`  ✓ store/${name}`);
}
console.log("Done. 5 screenshots ready to upload (Chrome Web Store accepts up to 5).");
