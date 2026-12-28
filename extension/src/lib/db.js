// Telltale — IndexedDB persistence (F6). The contract is the only copy of the
// data, so this layer also versions the schema and exposes eviction signals.
const DB_NAME = "telltale";
const DB_VERSION = 2;

let _db = null;

export function open() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      // Forward-only migrations keyed off oldVersion.
      if (e.oldVersion < 1) {
        const sig = db.createObjectStore("signatures", { keyPath: "id" });
        sig.createIndex("origin", "origin", { unique: false });
        const drift = db.createObjectStore("drifts", { keyPath: "id", autoIncrement: true });
        drift.createIndex("origin", "origin", { unique: false });
        drift.createIndex("signatureId", "signatureId", { unique: false });
        db.createObjectStore("origins", { keyPath: "origin" });
        db.createObjectStore("suppressions", { keyPath: "key" });
        db.createObjectStore("meta", { keyPath: "key" });
      }
      if (e.oldVersion < 2) {
        // v2 — pinned baselines (F14) and imported specs (F15).
        const base = db.createObjectStore("baselines", { keyPath: "id" });
        base.createIndex("origin", "origin", { unique: false });
        db.createObjectStore("specs", { keyPath: "origin" });
      }
    };
    req.onsuccess = () => { _db = req.result; resolve(_db); };
    req.onerror = () => reject(req.error);
  });
}

function tx(store, mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const out = fn(s);
    t.oncomplete = () => resolve(out._result !== undefined ? out._result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
const req2promise = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const get = (store, key) => open().then((db) => req2promise(db.transaction(store).objectStore(store).get(key)));
export const put = (store, val) => tx(store, "readwrite", (s) => s.put(val));
export const del = (store, key) => tx(store, "readwrite", (s) => s.delete(key));

export function allByIndex(store, index, value) {
  return open().then((db) => req2promise(
    db.transaction(store).objectStore(store).index(index).getAll(value)));
}
export function all(store) {
  return open().then((db) => req2promise(db.transaction(store).objectStore(store).getAll()));
}

const prefixRange = (prefix) => IDBKeyRange.bound(prefix, `${prefix}\uffff`);

// Every row whose primary key starts with `prefix`.
export function allByPrefix(store, prefix) {
  return open().then((db) => req2promise(db.transaction(store).objectStore(store).getAll(prefixRange(prefix))));
}
const delByPrefix = (store, prefix) => tx(store, "readwrite", (s) => s.delete(prefixRange(prefix)));

// "Forget this origin": remove everything recorded about it, including the
// noise rules and status counters whose keys contain its URLs.
export async function forgetOrigin(origin, host = origin) {
  const ids = async (store) => (await allByIndex(store, "origin", origin)).map((r) => r.id);
  const [sigs, drifts, baselines] = await Promise.all(["signatures", "drifts", "baselines"].map(ids));
  await Promise.all([
    ...sigs.map((id) => del("signatures", id)),
    ...drifts.map((id) => del("drifts", id)),
    ...baselines.map((id) => del("baselines", id)),
    ...["rest", "gql", "ws", "grpc"].flatMap((kind) =>
      [delByPrefix("suppressions", `${kind}|${host}|`), delByPrefix("meta", `${kind}|${host}|`)]),
    del("meta", `uc|${origin}`),
    del("specs", origin),
    del("origins", origin),
  ]);
}

// Request durable storage so Chrome won't silently evict the contract (§12).
export async function ensurePersisted() {
  try {
    if (!navigator.storage || !navigator.storage.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch { return false; }
}

export async function quota() {
  try { return (await navigator.storage?.estimate?.()) || {}; }
  catch { return {}; }
}
