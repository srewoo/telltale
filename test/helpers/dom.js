// Helpers for mounting a UI controller in jsdom against its REAL HTML markup.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

const UI = (name) => join(process.cwd(), "extension", "ui", name);

// Extract the inner <body> markup from an HTML file so we render the same DOM
// the extension ships, without nesting <html>/<head> or triggering asset loads.
export function bodyOf(htmlFile) {
  const html = readFileSync(UI(htmlFile), "utf8");
  const m = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const inner = m ? m[1] : html;
  // Strip the module <script> tag — the test imports the module itself.
  return inner.replace(/<script[\s\S]*?<\/script>/gi, "");
}

export const tick = () => new Promise((r) => setTimeout(r, 0));
export async function settle(n = 3) { for (let i = 0; i < n; i++) await tick(); }

/**
 * Mount a UI module fresh: reset DOM, install chrome, set the URL, reset the
 * module registry, then import so its top-level IIFE runs against this DOM.
 * @param {object} cfg
 * @param {string} cfg.html       HTML filename under extension/ui
 * @param {string} cfg.module     module path to import (relative to repo)
 * @param {object} cfg.chrome     chrome mock (already created)
 * @param {string} [cfg.search]   location search string, e.g. "?tabId=1"
 */
export async function mount({ html, module, chrome, search }) {
  document.documentElement.innerHTML = `<head></head><body>${bodyOf(html)}</body>`;
  if (search != null) window.history.replaceState({}, "", `/${html}${search}`);
  vi.stubGlobal("chrome", chrome);
  vi.resetModules();
  await import(module);
  await settle();
}
