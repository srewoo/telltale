#!/usr/bin/env node
// Generate the extension icons + Chrome Web Store promotional assets from one
// vector source. The mark depicts API contract drift: a steady baseline that
// diverges into an alert dot (the "telltale").
//
// Usage: node scripts/gen-assets.mjs
import { Resvg } from "@resvg/resvg-js";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const ICONS = join(root, "extension", "icons");
const STORE = join(root, "store");
mkdirSync(ICONS, { recursive: true });
mkdirSync(STORE, { recursive: true });

const CREAM = "#F7F4EF";
const DARK = "#9C4724";

// The drift mark, drawn in a 128×128 box. `bg` toggles the rounded-tile
// background (on for the app icon, off when placed on a promo canvas).
function mark({ bg = true } = {}) {
  return `
  ${bg ? `<rect x="4" y="4" width="120" height="120" rx="28" fill="url(#bg)"/>` : ""}
  <g stroke="${CREAM}" stroke-opacity="0.35" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="M30 34 q-8 0 -8 10 v6 q0 8 -7 14 q7 6 7 14 v6 q0 10 8 10"/>
    <path d="M98 34 q8 0 8 10 v6 q0 8 7 14 q-7 6 -7 14 v6 q0 10 -8 10"/>
  </g>
  <path d="M34 86 H94" stroke="${CREAM}" stroke-opacity="0.4" stroke-width="5" stroke-linecap="round" stroke-dasharray="2 9"/>
  <path d="M34 86 H66 L96 48" stroke="${CREAM}" stroke-width="10" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="96" cy="48" r="10.5" fill="${CREAM}" stroke="${DARK}" stroke-width="4"/>`;
}

const GRAD = `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#C16A43"/><stop offset="1" stop-color="#9C4724"/>
  </linearGradient>`;

function iconSVG() {
  return `<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><defs>${GRAD}</defs>${mark()}</svg>`;
}

// A promo canvas: brand-tinted background, the mark in a tile on the left, and
// the wordmark + tagline on the right. Copy is width-aware so nothing clips.
function promoSVG(w, h) {
  const compact = w < 800;
  const tile = Math.round(h * (compact ? 0.46 : 0.52));
  const tx = Math.round(h * (compact ? 0.12 : 0.16));
  const ty = Math.round((h - tile) / 2);
  const textX = tx + tile + Math.round(h * 0.09);
  const font = "Inter, Helvetica, Arial, sans-serif";
  const nameSize = Math.round(h * (compact ? 0.15 : 0.17));
  const tagSize = Math.round(h * (compact ? 0.058 : 0.07));
  const baseY = Math.round(h * (compact ? 0.45 : 0.46));
  const tagline = compact ? "Catch API drift early." : "Your API changed. Telltale noticed.";
  const sub = compact ? "Local-first · zero-config" : "API Drift &amp; Schema Detector · local-first";
  return `<svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">
  <defs>${GRAD}
    <linearGradient id="page" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#F7F4EF"/><stop offset="1" stop-color="#EFEAE1"/>
    </linearGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#page)"/>
  <g transform="translate(${tx} ${ty}) scale(${tile / 128})">${mark()}</g>
  <text x="${textX}" y="${baseY}" font-family="${font}" font-weight="700" font-size="${nameSize}" fill="#2B2622">Telltale</text>
  <text x="${textX}" y="${baseY + tagSize + Math.round(h * 0.05)}" font-family="${font}" font-weight="500" font-size="${tagSize}" fill="#9C4724">${tagline}</text>
  <text x="${textX}" y="${baseY + tagSize * 2 + Math.round(h * 0.1)}" font-family="${font}" font-weight="450" font-size="${Math.round(tagSize * 0.82)}" fill="#6B6358">${sub}</text>
</svg>`;
}

function render(svg, width, out) {
  const r = new Resvg(svg, { fitTo: { mode: "width", value: width }, font: { loadSystemFonts: true } });
  writeFileSync(out, r.render().asPng());
  console.log(`  ✓ ${out.replace(root + "/", "")} (${width}px)`);
}

console.log("Generating extension icons…");
for (const size of [16, 48, 128]) render(iconSVG(), size, join(ICONS, `icon${size}.png`));

console.log("Generating Web Store assets…");
render(iconSVG(), 128, join(STORE, "store-icon-128.png"));
render(promoSVG(440, 280), 440, join(STORE, "small-promo-440x280.png"));
render(promoSVG(1400, 560), 1400, join(STORE, "marquee-1400x560.png"));

console.log("Done. Screenshots (1280×800) must be captured from the live side panel — see store/STORE_LISTING.md.");
