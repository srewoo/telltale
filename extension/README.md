# Telltale — Chrome Extension (v1.1)

API Drift & Schema Detector. Passively learns your API's contract from real
browser traffic and tells you the moment a response drifts. Local-first — stores
shapes, not values.

Implements PRD v1.0 (F1–F8b): tiered capture, signature/GraphQL keying,
confidence-gated schema inference, drift detection + taxonomy, volatile-field
suppression, IndexedDB persistence, tab-scoped side panel, privacy controls,
single-endpoint export, and the mark-as-noise feedback loop — plus v1.1
(F14 pinned baselines, F15 OpenAPI conformance, request-side inference,
WebSocket/gRPC-web capture, and durable backup/restore).

## What's new in 1.1

| | |
|---|---|
| **Pinned baselines (F14)** | Freeze today's contract as *approved*. The learned schema keeps absorbing traffic; the baseline never does — so a breaking deploy can't quietly become the new normal. Drift is reported against both, labelled `vs baseline`. |
| **OpenAPI conformance (F15)** | Import your team's OpenAPI 3.x JSON and see where the published spec and real traffic disagree — undocumented endpoints, declared-but-never-seen paths, type/nullability/enum mismatches. Adopt the spec as the baseline for every endpoint it describes in one click. |
| **Request-side inference** | Request bodies get their own inferred schema, their own exports, and their own drift, tagged `request`. |
| **Query-aware identity** | Parameter *names* always key an endpoint; parameter *values* key it for configured discriminators (`type`, `view`, …), so `?type=user` and `?type=order` stop collapsing into one meaningless union while `?page=2` doesn't explode into its own endpoint. |
| **WebSocket & gRPC-web** | Socket frames are keyed by message type (the WS equivalent of GraphQL operation keying). gRPC-web frames are decoded structurally from the protobuf wire format — field numbers and wire types, no `.proto` needed. |
| **Durable storage** | Quota monitoring, an eviction tripwire that lives *outside* IndexedDB, and an automatic daily backup you can restore from. |

## Load it in Chrome

1. Open `chrome://extensions`
2. Toggle **Developer mode** (top-right)
3. Click **Load unpacked** and select this `extension/` folder
4. Pin Telltale, open any site, click the toolbar icon → **toggle capture on** for that origin.
   Chrome asks for access to *that one site*; accept it.
5. **Reload the tab** (the popup offers a button) — the interceptor has to run
   before the page's own scripts.
6. Browse normally. Click **Open panel →** to watch endpoints get learned and drift appear.

> To try Tier-2 Deep Capture unpacked, run `npm run build` and load
> `dist/extension-deep/` instead — that variant carries the `debugger` permission.

> Requires Chrome 114+ (MAIN-world content scripts + side panel).

## How to see it work fast

- Open a site with a JSON API (e.g. a SPA dashboard, or any page calling `/api/...`).
- Enable capture in the popup. Reload / click around so endpoints repeat (≥10 samples
  promotes fields to "expected").
- Trigger a change (e.g. a different API response shape) → drift appears in the panel
  with a before/after diff. Even before any drift, **Export a type** works on day one.

## Architecture

```
interceptor.template.js  SOURCE for the MAIN-world script
interceptor.js  GENERATED — do not edit. MAIN world, document_start; patches
                fetch/XHR/WebSocket, clones responses, extracts the structural
                SHAPE in-page, posts over a nonce channel. Shape + gRPC logic is
                inlined from lib/ at generation time (see below).
content.js      ISOLATED — issues the nonce, applies per-origin + redaction policy,
                relays observations to the worker
background.js   service worker — signature normalization (REST/GraphQL/WS/gRPC),
                inference + confidence, drift detection against the learned schema
                AND any pinned baseline, volatile suppression, IndexedDB,
                badge/notifications, tab-scoped side-panel state machine
lib/            signature · inference · drift · baseline · spec · grpc · export ·
                envdiff · serialize · backup · db (pure, unit-tested logic)
ui/             sidepanel · popup · options (+ shared styles.css tokens)
```

### Why interceptor.js is generated

A MAIN-world content script is a classic script: it cannot `import`. The shape
extraction it performs must therefore be textually present in the file — and the
worker needs identical logic for Tier-2. Two hand-maintained copies of the core
drift primitive is precisely the bug a drift detector cannot afford, so the copy
is generated from `interceptor.template.js` plus the inlined `lib/` modules:

```
npm run gen          # regenerate extension/src/interceptor.js
npm run gen:check    # fail if the committed file is stale (runs in build + tests)
```

`test/unit/gen-interceptor.test.js` fails the suite if a lib changes without a
regenerate, and `test/integration/interceptor.test.js` asserts the running
interceptor produces shapes identical to `lib/shape.js` across a fixture corpus —
so the two can't diverge even if the codegen were bypassed.

## Scope notes (honest coverage)

- **Tier 1 (default, implemented):** `fetch` + `XHR`, JSON responses. Clones before
  reading; fail-open so it can never break the host app.
- **Tier 2 (deep capture via `chrome.debugger`, implemented — DEEP BUILD ONLY):**
  opt-in per origin. Attaches the debugger and observes `Network.*`
  (responseReceived → getResponseBody), `Network.eventSourceMessageReceived` for
  SSE, and `Network.webSocketFrame*` for socket frames — so it captures traffic
  Tier-1 cannot see: **service-worker-mediated, SSE, streaming, page-opaque**, and
  sockets opened before injection. Chrome forbids `debugger` in
  `optional_permissions`, so it cannot be granted at runtime; it therefore ships
  only in the separate **Telltale Deep** package (see *Two builds*). In the
  standard build the control is hidden and explains where to find it. When Deep is
  installed, nothing is captured through CDP until you enable Deep Capture for a
  specific origin; Chrome shows its "debugging this tab" banner while active, and
  Telltale backs off if DevTools is already attached.
- **WebSocket (implemented):** Tier-1 wraps the page's `WebSocket` constructor
  (instance-level `send` patch, no prototype mutation) and Tier-2 reads CDP frame
  events. Text JSON frames only; binary frames are reported once per socket as
  uncaptured rather than silently dropped. Frames are keyed by message type.
- **gRPC-web (implemented, structural):** frames are unwrapped and the protobuf
  wire format is walked to produce field-number/wire-type shapes. Without `.proto`
  descriptors there are no field *names* — `$.4` rather than `$.userId` — but
  "field 4 vanished" and "field 2 changed from varint to string" are caught
  exactly as on JSON. `grpc-web+json` and `grpc-web-text` are decoded fully.
  Binary protobuf field-name resolution remains a non-goal.
- **Privacy:** default redaction is shapes-only — raw values are stripped in the
  content script before anything is persisted, in both directions (request and
  response). Capture is per-origin opt-in.

## Two builds

`npm run build` produces both:

| Zip | Permissions | For |
|---|---|---|
| `telltale-v1.1.0.zip` | `storage` `sidePanel` `notifications` `tabs` `scripting` `unlimitedStorage` | Everyone. **No site access at install** — Telltale asks for one origin at a time, when you enable it. Tier-1 capture (`fetch`/XHR/WebSocket) only. |
| `telltale-deep-v1.1.0.zip` | the above **+ `debugger`** | Engineers who need Tier-2 (service-worker-served, SSE, streaming, opaque bodies, sockets opened before injection) and accept Chrome's "debugging this tab" banner. |

`debugger` cannot be an optional permission, so the only way to keep it out of
the default install prompt is a separate package. The standard build hides the
Deep Capture control and explains where to get it, rather than offering a toggle
that can't work. `scripts/build.mjs` fails the build if the standard manifest ever
regains `debugger`, declared `host_permissions`, or declared `content_scripts` —
those invariants are also asserted in `test/integration/privilege.test.js`.

## How site access works

Nothing is declared for `<all_urls>` any more. v1.0 declared content scripts on
every URL, which meant Chrome asked for "read and change all your data on all
websites" at install whether or not you ever enabled a single origin — the
per-origin opt-in was real in the code and a fiction in the prompt.

Now:

1. You click **Watch this site** (popup, panel, or Options).
2. That click requests the host permission for **that origin only** — Chrome
   shows a one-line prompt naming the site.
3. The worker registers two content scripts scoped to `https://that-origin/*`:
   `content.js` (ISOLATED) and `interceptor.js` (MAIN).
4. **Reload the tab.** Registration applies to future navigations, and the
   interceptor must patch `fetch`/XHR/WebSocket before the page's own bundles
   run — so this is a real requirement, not a nicety. The UI offers the reload
   instead of taking your page state away without asking.

Pausing an origin unregisters the scripts but keeps the grant, so resuming needs
no second prompt. **Forget** hands the access back as well as deleting the data.
If you revoke a site from `chrome://extensions`, Telltale notices, unregisters,
and says "access revoked" rather than showing a healthy toggle that captures
nothing.

## Permissions rationale

`storage` + `unlimitedStorage` (IndexedDB contract — the only copy; `storage` also
holds the backup and the eviction tripwire, which must live outside IndexedDB to
survive an eviction), `sidePanel` + `tabs` (tab-scoped panel + per-tab badge;
reads `tab.url` to scope by origin), `notifications` (high-severity drift and
data-loss alerts), `scripting` (registers the capture scripts for the origins you
opt into — this is what replaced the blanket `<all_urls>` declaration).
Site access is **optional** and requested one origin at a time. `debugger` appears
only in the separate Deep build.

Still outstanding: `tabs` triggers Chrome's "read your browsing history" warning.
It can likely be dropped in favour of `activeTab` plus the per-origin grants,
but the panel's tab-binding and per-tab badge read `tab.url` for tabs the user
hasn't granted, so it needs its own change rather than a one-line edit.

## Upgrading from 1.0

Endpoint signatures now include a query-parameter component (see Options →
Endpoint identity). Endpoints **without** a query string keep their existing
signature and their learned history. Endpoints that were learned **with** a query
string re-learn under the new key; the old records remain until you forget the
origin. The IndexedDB schema migrates forward automatically (v1 → v2 adds the
`baselines` and `specs` stores); nothing is deleted.
