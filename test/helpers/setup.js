// Global test setup. Provides browser-ish globals that jsdom omits and that the
// extension code touches: navigator.storage, navigator.clipboard, URL object
// URLs, crypto. Guards everything so it is a no-op under the `node` environment
// (where `navigator`/`URL.createObjectURL`/DOM globals are absent and the
// integration tests provide their own).
import { vi } from "vitest";

if (typeof navigator !== "undefined") {
  if (!("storage" in navigator)) {
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      writable: true,
      value: {
        persist: vi.fn().mockResolvedValue(true),
        persisted: vi.fn().mockResolvedValue(true),
        estimate: vi.fn().mockResolvedValue({ usage: 1024, quota: 1048576 }),
      },
    });
  }
  if (!navigator.clipboard) {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  }
}

// Object URLs (used by download buttons) are always faked: jsdom has none, and
// vitest's own shim cannot read jsdom Blobs.
if (typeof URL !== "undefined") {
  URL.createObjectURL = vi.fn(() => "blob:telltale");
  URL.revokeObjectURL = vi.fn();
}

// Anchor.click() attempts navigation in jsdom; neutralise it for download flows.
if (typeof HTMLAnchorElement !== "undefined") {
  HTMLAnchorElement.prototype.click = vi.fn();
}

// jsdom's window.close() tears down the document, which would break subsequent
// tests in the same file (the popup calls it after opening the side panel).
if (typeof window !== "undefined") {
  window.close = vi.fn();
}

// crypto.randomUUID exists in Node 20, but guard for safety.
if (!globalThis.crypto) globalThis.crypto = {};
if (!globalThis.crypto.randomUUID) {
  let n = 0;
  globalThis.crypto.randomUUID = () => `00000000-0000-4000-8000-${String(n++).padStart(12, "0")}`;
}
