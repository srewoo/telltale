// Telltale — MAIN-world interceptor (Tier 1). SOURCE TEMPLATE.
//
// Runs at document_start BEFORE app bundles capture fetch/XHR/WebSocket.
// Clones responses (never consumes the app's stream), extracts a structural
// SHAPE in-page (so only a tiny descriptor crosses the bridge), and hands it to
// the ISOLATED content script over a private channel.
// Fail-open: any error falls through to the original call; never breaks the app.
//
// A MAIN-world classic script cannot `import`, so the shared shape/gRPC logic is
// INLINED from lib/ at build time by scripts/gen-interceptor.mjs — that is why
// this is a template and extension/src/interceptor.js is generated. Never hand-
// maintain two copies of the shape logic: a drift detector whose own core can
// silently diverge is the one bug we can't afford.
(() => {
  "use strict";
  if (window.__telltaleInstalled) return;
  Object.defineProperty(window, "__telltaleInstalled", { value: true, configurable: true });

  // ---- private channel to the content script ----
  // Both scripts run at document_start, before any page script exists, and agree
  // on a random event name synchronously. Page code never sees the name, so it
  // can neither read observations nor forge them. The primitives are captured
  // now because the page may replace them later.
  const { CustomEvent, JSON: { stringify } } = window;
  const dispatch = EventTarget.prototype.dispatchEvent.bind(document);
  const listen = EventTarget.prototype.addEventListener.bind(document);
  const channel = `tt-${Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join("")}`;
  const offerChannel = () => dispatch(new CustomEvent("telltale:channel", { detail: channel }));
  // Whichever script loads second completes the handshake. Once the content
  // script has accepted, stop answering: later greetings come from the page.
  listen("telltale:hello", offerChannel);
  listen("telltale:accepted", () => document.removeEventListener("telltale:hello", offerChannel), { once: true });
  offerChannel();

  function post(obs) {
    // Strings cross the world boundary intact in every browser; objects do not.
    try { dispatch(new CustomEvent(channel, { detail: stringify(obs) })); }
    catch { /* never break the page */ }
  }

  /* @telltale:inline lib/shape.js */

  /* @telltale:inline lib/grpc.js */

  /* @telltale:inline lib/binary.js */

  // Local alias so the generated code reads like the original interceptor.
  const shape = (v, depth) => buildShape(v, depth || 0);

  // ---- observation builders --------------------------------------------------
  const now = () => performance.now();

  /**
   * @param {{method?:string,url?:string,status?:number,ct?:string,started?:number,ended?:number,header?:(n:string)=>string|null}} r
   */
  function baseObs(r) {
    const obs = { method: String(r.method || "GET").toUpperCase(), url: r.url, status: r.status || 0,
      contentType: r.ct || "", ts: Date.now() };
    if (r.started != null) obs.ms = Math.round((r.ended ?? now()) - r.started);
    if (r.header) obs.headers = pickHeaders(r.header);
    return obs;
  }

  // Attach the REQUEST body's shape (B4). Drift on what we SEND is a real
  // signal: a client that starts omitting a field, or sends a string where the
  // server expects a number, breaks in exactly the same way.
  function withRequestShape(obs, reqBody) {
    const parsed = parseJsonBody(reqBody);
    if (parsed) obs.reqShape = shape(parsed, 0);
    return obs;
  }

  function textObs(r, body, reqBody) {
    const obs = baseObs(r);
    const gql = parseGqlInfo(reqBody);
    if (gql) obs.gql = gql;
    if (jsonish(r.ct) && body) {
      try { obs.shape = shape(JSON.parse(body), 0); } catch { obs.parseError = true; }
    } else obs.nonJson = true;
    return withRequestShape(obs, reqBody);
  }

  // gRPC-web: length-prefixed frames wrapping protobuf (or JSON). We can't know
  // field names without descriptors, but field numbers + wire types catch the
  // same breakage classes. See lib/grpc.js.
  function grpcObs(r, bytes, reqBody) {
    const obs = baseObs(r);
    obs.grpc = { path: grpcPathOf(r.url) };
    const g = grpcShape(bytes, r.ct);
    if (g.json) obs.shape = shape(g.json, 0);
    else if (g.shape) obs.shape = g.shape;
    else if (g.parseError) obs.parseError = true;
    else obs.nonJson = true;
    if (g.frames) obs.grpc.frames = g.frames;
    return withRequestShape(obs, reqBody);
  }

  const uncaptured = (method, url, why, status = 0) =>
    post({ method: String(method || "GET").toUpperCase(), url: String(url || ""), status, contentType: "", ts: Date.now(), uncaptured: why });

  // ---- patch fetch ----
  // Read what the call will send WITHOUT disturbing it. Must run before the real
  // fetch, which consumes a Request's body.
  function describeRequest([input, init]) {
    const isRequest = typeof Request === "function" && input instanceof Request;
    const method = init?.method || (isRequest ? input.method : "GET");
    const out = { method, url: isRequest ? input.url : String(input), body: null };
    if (typeof init?.body === "string") out.body = init.body;
    else if (init?.body == null && isRequest && input.body !== null && !input.bodyUsed &&
             !/^(GET|HEAD)$/i.test(method) && jsonish(input.headers.get("content-type"))) {
      out.body = input.clone().text().catch(() => null);
    }
    return out;
  }

  async function observeResponse(res, req, started) {
    // Opaque (no-cors) / status-0 responses are unreadable from the page —
    // surface them as uncaptured so the panel can nudge Deep Capture (F1).
    if (res.type === "opaque" || res.type === "opaqueredirect" || res.status === 0) {
      uncaptured(req.method, res.url || req.url, res.type || "opaque", res.status || 0);
      return;
    }
    const ended = now();              // time to headers, before we read the body
    const header = (n) => res.headers.get(n);
    const r = { method: req.method, url: res.url || req.url, status: res.status, ct: header("content-type") || "",
      started, ended, header };
    // A stream may never end; reading a clone of it would buffer forever.
    if (/^text\/event-stream/i.test(r.ct)) { uncaptured(req.method, r.url, "stream", r.status); return; }
    if (!isGrpcWeb(r.ct)) {
      // Bodies are read from a clone, never the app's own stream, and only when
      // they are JSON: nothing else about other responses is used.
      const text = jsonish(r.ct) ? await res.clone().text() : "";
      post(textObs(r, text, await req.body));
      return;
    }
    const clone = res.clone();
    const bytes = isGrpcWebText(r.ct) ? b64ToBytes(await clone.text()) : new Uint8Array(await clone.arrayBuffer());
    if (bytes) post(grpcObs(r, bytes, await req.body));
  }

  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (...args) {
      let req = null;
      try { req = describeRequest(args); } catch { /* fail-open */ }
      const started = now();
      const p = origFetch.apply(this, args);
      if (req) p.then((res) => observeResponse(res, req, started)).catch(() => { /* fail-open */ });
      return p;
    };
  }

  // ---- patch XHR ----
  const XHR = window.XMLHttpRequest;
  const xhrInfo = new WeakMap();      // private: nothing is written onto the app's object

  function observeXHR(xhr, info) {
    const header = (n) => xhr.getResponseHeader(n);
    const r = { method: info.method, url: xhr.responseURL || info.url, status: xhr.status,
      ct: header("content-type") || "", started: info.started, ended: info.headersAt ?? now(), header };
    const readable = xhr.responseType === "" || xhr.responseType === "text";
    if (isGrpcWeb(r.ct)) {
      let bytes = null;
      if (isGrpcWebText(r.ct) && readable) bytes = b64ToBytes(xhr.responseText);
      else if (xhr.response instanceof ArrayBuffer) bytes = new Uint8Array(xhr.response);
      if (bytes) post(grpcObs(r, bytes, info.body));
      return;
    }
    const text = readable ? xhr.responseText || "" : xhr.responseType === "json" ? stringify(xhr.response) : "";
    post(textObs(r, text, info.body));
  }

  if (XHR) {
    const open = XHR.prototype.open, send = XHR.prototype.send;
    XHR.prototype.open = function (method, url, ...rest) {
      xhrInfo.set(this, { method, url: String(url) });
      return open.call(this, method, url, ...rest);
    };
    XHR.prototype.send = function (body) {
      try {
        const info = { ...xhrInfo.get(this), body: typeof body === "string" ? body : null, started: now() };
        this.addEventListener("readystatechange", () => { if (this.readyState === 2) info.headersAt = now(); });
        this.addEventListener("load", () => { try { observeXHR(this, info); } catch { /* fail-open */ } }, { once: true });
      } catch { /* fail-open */ }
      return send.call(this, body);
    };
  }

  // ---- patch WebSocket ----
  // Sockets are the loudest thing on the page, so this path is capped hard: past
  // WS_SATURATE frames for a given (path, direction, message type) we post 1 in
  // WS_SAMPLE. The worker still drift-checks everything it receives; this cap is
  // about not flooding the message bridge.
  const WS_SATURATE = 300;
  const WS_SAMPLE = 10;
  const wsCounts = new Map();

  function wsShouldPost(key) {
    const n = (wsCounts.get(key) || 0) + 1;
    wsCounts.set(key, n);
    if (n <= WS_SATURATE) return true;
    return n % WS_SAMPLE === 0;
  }

  function wsPathOf(url) {
    try { return new URL(url, location.href).pathname; } catch { return String(url || "/"); }
  }

  function postFrame(url, dir, msgType, frameShape) {
    const path = wsPathOf(url);
    if (!wsShouldPost(`${path}|${dir}|${msgType || "*"}`)) return;
    post({ method: "WS", url, status: 200, contentType: "application/json", ts: Date.now(),
      ws: { path, dir, msgType }, shape: frameShape });
  }

  async function bytesOf(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));   // the app may reuse its buffer
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    if (typeof Blob === "function" && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
    return null;
  }

  async function binaryFrame(url, dir, data, state) {
    const decoder = (state.decoders[dir] ||= binaryDecoder(protoShape));
    if (decoder.failed) return;
    const bytes = await bytesOf(data);
    if (!bytes) return;
    for (const f of decoder.push(bytes)) {
      if (f.shape) postFrame(url, dir, null, f.shape);
      else postFrame(url, dir, wsMessageType(f.value), shape(f.value, 0));
    }
    // Report an unknown encoding once per socket so the gap is visible.
    if (decoder.failed && !state.reported) { state.reported = true; uncaptured("WS", url, "ws-binary"); }
  }

  function wsFrame(url, dir, data, state) {
    if (typeof data !== "string") { binaryFrame(url, dir, data, state).catch(() => {}); return; }
    try {
      const value = parseJsonBody(data);            // null for heartbeats / protocol chatter
      if (value) postFrame(url, dir, wsMessageType(value), shape(value, 0));
    } catch { /* fail-open */ }
  }

  const OrigWS = window.WebSocket;
  if (OrigWS) {
    const instrument = (ws, url) => {
      const state = { decoders: {}, reported: false };
      ws.addEventListener("message", (ev) => wsFrame(url, "in", ev.data, state));
      const origSend = ws.send;
      // Patch the INSTANCE, not the prototype: no global mutation, and an app
      // that replaces WebSocket.prototype.send later still works.
      ws.send = function (data) {
        try { wsFrame(url, "out", data, state); } catch { /* fail-open */ }
        return origSend.call(this, data);
      };
    };
    // A Proxy keeps `instanceof`, statics, `new.target` and subclassing working.
    window.WebSocket = new Proxy(OrigWS, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        try { instrument(ws, new URL(String(args[0]), location.href).href); } catch { /* fail-open */ }
        return ws;
      },
    });
  }

  // ---- web workers ----
  // A worker has its own fetch, and wrapping its script would change its base
  // URL and trip the site's CSP. So the gap is reported, not silently ignored;
  // the Deep build captures it.
  for (const kind of ["Worker", "SharedWorker"]) {
    const Orig = window[kind];
    if (typeof Orig !== "function") continue;
    window[kind] = new Proxy(Orig, {
      construct(target, args, newTarget) {
        const w = Reflect.construct(target, args, newTarget);
        uncaptured("GET", String(args[0]), "web-worker");
        return w;
      },
    });
  }
})();
