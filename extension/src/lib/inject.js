// Telltale — dynamic content-script registration (least-privilege capture).
//
// v1.0 declared content scripts on `<all_urls>`. That made the per-origin opt-in
// a lie at install time: Chrome asks for "read and change all your data on all
// websites" whether or not the user ever enables a single origin, and the
// `optional_host_permissions` block bought nothing.
//
// Now nothing is declared. When the user enables an origin from a user gesture,
// the UI requests that origin's host permission and the worker registers the two
// content scripts for exactly that origin. Disable, and they are unregistered.
// The install prompt no longer mentions website access at all.
//
// Two registrations per origin, because the pair must run in different worlds:
//   ISOLATED — content.js, the policy gate + nonce issuer
//   MAIN     — interceptor.js, which must patch fetch/XHR/WebSocket in the page
const PREFIX = "tt-";
const ISO = (key) => `${PREFIX}iso-${key}`;
const MAIN = (key) => `${PREFIX}main-${key}`;

// A registration id must be a stable, filesystem-ish token; an origin isn't.
// Punctuation is encoded, not collapsed: "a-b.com" and "a.b.com" are two sites.
export const keyFor = (origin) => String(origin).replace(/[^a-z0-9]/gi, (c) => `_${c.charCodeAt(0).toString(16)}`);

// Host permission + match pattern for one origin, and nothing broader.
export const patternFor = (origin) => `${String(origin).replace(/\/+$/, "")}/*`;

const scripting = () => chrome?.scripting;
export const available = () => typeof scripting()?.registerContentScripts === "function";

// ---- host permissions -----------------------------------------------------
export async function hasHostPermission(origin) {
  try { return await chrome.permissions.contains({ origins: [patternFor(origin)] }); }
  catch { return false; }
}

/**
 * Must be called from a user gesture (popup / side panel / options click) —
 * Chrome rejects permission requests from the service worker.
 */
export async function requestHostPermission(origin) {
  try { return await chrome.permissions.request({ origins: [patternFor(origin)] }); }
  catch { return false; }
}

export async function removeHostPermission(origin) {
  try { return await chrome.permissions.remove({ origins: [patternFor(origin)] }); }
  catch { return false; }
}

// ---- registration ---------------------------------------------------------
async function current() {
  try { return (await scripting().getRegisteredContentScripts()) || []; }
  catch { return []; }
}

// Origins Telltale currently has scripts registered for.
export async function registeredKeys() {
  const ids = (await current()).map((s) => s.id).filter((id) => id.startsWith(PREFIX));
  return new Set(ids.map((id) => id.replace(/^tt-(iso|main)-/, "")));
}

export async function unregisterFor(origin) {
  if (!available()) return false;
  const key = keyFor(origin);
  const ids = (await current()).map((s) => s.id).filter((id) => id === ISO(key) || id === MAIN(key));
  if (!ids.length) return false;
  try { await scripting().unregisterContentScripts({ ids }); return true; }
  catch { return false; }
}

/**
 * Register capture for one origin. Returns a reason string on failure rather
 * than throwing, because the caller is a message handler and the UI needs to
 * explain the outcome ("grant access to this site").
 */
export async function registerFor(origin) {
  if (!available()) return { ok: false, reason: "unsupported" };
  if (!(await hasHostPermission(origin))) return { ok: false, reason: "no-permission" };
  const key = keyFor(origin);
  const match = patternFor(origin);
  // Re-registering an existing id throws, so clear first — this also makes the
  // call idempotent across worker restarts.
  await unregisterFor(origin);
  // allFrames reaches embedded frames of this same origin only: `matches` and the
  // host grant still exclude every other site's frames.
  try {
    await scripting().registerContentScripts([
      { id: ISO(key), matches: [match], js: ["src/content.js"],
        runAt: "document_start", allFrames: true, world: "ISOLATED", persistAcrossSessions: true },
      { id: MAIN(key), matches: [match], js: ["src/interceptor.js"],
        runAt: "document_start", allFrames: true, world: "MAIN", persistAcrossSessions: true },
    ]);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

/**
 * Make the registered set match the enabled set exactly. Runs on worker
 * spin-up (registrations persist, but the enabled set is the source of truth)
 * and whenever a permission or policy changes.
 *
 * @param {string[]} enabledOrigins origins with capture enabled AND not denied
 */
export async function reconcile(enabledOrigins) {
  if (!available()) return { registered: [], removed: [], skipped: enabledOrigins.slice() };
  const want = new Map();
  for (const o of enabledOrigins) want.set(keyFor(o), o);
  const have = await registeredKeys();

  const removed = [];
  for (const key of have) {
    if (!want.has(key)) {
      const ids = [ISO(key), MAIN(key)];
      try { await scripting().unregisterContentScripts({ ids }); removed.push(key); } catch { /* already gone */ }
    }
  }

  const registered = [], skipped = [];
  for (const [key, origin] of want) {
    // Permission can be revoked from chrome://extensions without telling us, so
    // check every time rather than trusting the stored policy.
    if (!(await hasHostPermission(origin))) {
      if (have.has(key)) await unregisterFor(origin);
      skipped.push(origin);
      continue;
    }
    const r = await registerFor(origin);
    (r.ok ? registered : skipped).push(origin);
  }
  return { registered, removed, skipped };
}
