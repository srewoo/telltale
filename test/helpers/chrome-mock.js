// A self-contained, configurable mock of the subset of the `chrome.*` extension
// API surface that Telltale uses. Built to be driven from tests: every event
// hub exposes `_emit(...)` and listener arrays, and `runtime.onMessage` can be
// dispatched via `dispatchMessage()`.
import { vi } from "vitest";

function makeEvent() {
  const listeners = [];
  return {
    addListener: vi.fn((fn) => listeners.push(fn)),
    removeListener: vi.fn((fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    }),
    hasListener: vi.fn((fn) => listeners.includes(fn)),
    _listeners: listeners,
    async _emit(...args) {
      for (const fn of listeners.slice()) await fn(...args);
    },
  };
}

// In-memory chrome.storage.local.
function makeStorageArea(initial = {}) {
  let store = { ...initial };
  return {
    get: vi.fn((keys) => {
      if (keys == null) return Promise.resolve({ ...store });
      if (typeof keys === "string") return Promise.resolve({ [keys]: store[keys] });
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (k in store) out[k] = store[k];
        return Promise.resolve(out);
      }
      // object form: keys-with-defaults
      const out = { ...keys };
      for (const k of Object.keys(keys)) if (k in store) out[k] = store[k];
      return Promise.resolve(out);
    }),
    set: vi.fn((obj) => { store = { ...store, ...obj }; return Promise.resolve(); }),
    remove: vi.fn((k) => { delete store[k]; return Promise.resolve(); }),
    clear: vi.fn(() => { store = {}; return Promise.resolve(); }),
    _dump: () => ({ ...store }),
  };
}

/**
 * Create a fresh chrome mock.
 * @param {object} opts
 * @param {Array<{id:number,url:string}>} opts.tabs  tabs returned by tabs.query/get
 * @param {object} opts.storage  initial chrome.storage.local contents
 */
export function makeChrome(opts = {}) {
  const tabs = opts.tabs || [{ id: 1, url: "https://app.example.com/page" }];
  let lastError = null;

  const runtime = {
    onMessage: makeEvent(),
    onInstalled: makeEvent(),
    onStartup: makeEvent(),
    sendMessage: vi.fn((msg, cb) => {
      // If a responder is supplied (UI tests), answer from it directly.
      if (opts.respond) {
        const r = opts.respond(msg);
        cb && cb(r);
        return Promise.resolve(r);
      }
      // Otherwise route to the registered onMessage listener (the background).
      const listener = runtime.onMessage._listeners[0];
      if (!listener) { cb && cb(undefined); return Promise.resolve(undefined); }
      return new Promise((resolve) => {
        const respond = (r) => { cb && cb(r); resolve(r); };
        listener(msg, {}, respond);
      });
    }),
    getURL: vi.fn((p) => `chrome-extension://telltale/${p}`),
    openOptionsPage: vi.fn(),
    get lastError() { return lastError; },
    set lastError(v) { lastError = v; },
  };

  const chrome = {
    runtime,
    storage: { local: makeStorageArea(opts.storage || {}) },
    tabs: {
      query: vi.fn(() => Promise.resolve(tabs.slice())),
      get: vi.fn((id) => {
        const t = tabs.find((x) => x.id === id);
        return t ? Promise.resolve(t) : Promise.reject(new Error("no tab"));
      }),
      sendMessage: vi.fn(() => Promise.resolve()),
      create: vi.fn(() => Promise.resolve({ id: 999 })),
      onActivated: makeEvent(),
      onRemoved: makeEvent(),
      onUpdated: makeEvent(),
    },
    action: {
      setBadgeText: vi.fn(() => Promise.resolve()),
      setBadgeBackgroundColor: vi.fn(() => Promise.resolve()),
    },
    sidePanel: {
      setPanelBehavior: vi.fn(() => Promise.resolve()),
      setOptions: vi.fn(() => Promise.resolve()),
      open: vi.fn(() => Promise.resolve()),
    },
    notifications: { create: vi.fn((opts2, cb) => cb && cb("notif-id")) },
    permissions: { contains: vi.fn(() => Promise.resolve(true)) },
    debugger: {
      attach: vi.fn((target, version, cb) => cb && cb()),
      detach: vi.fn((target, cb) => cb && cb()),
      sendCommand: vi.fn((target, method, params, cb) => cb && cb({})),
      onEvent: makeEvent(),
      onDetach: makeEvent(),
    },
    _tabs: tabs,
  };

  // Convenience: dispatch a message to the background's onMessage listener and
  // await the sendResponse value.
  chrome.dispatchMessage = (msg, sender = {}) =>
    new Promise((resolve) => {
      const listener = runtime.onMessage._listeners[0];
      if (!listener) return resolve(undefined);
      listener(msg, sender, resolve);
    });

  return chrome;
}

// Install a chrome mock as the global `chrome` for the duration of a test file.
export function installChrome(opts) {
  const chrome = makeChrome(opts);
  vi.stubGlobal("chrome", chrome);
  return chrome;
}
