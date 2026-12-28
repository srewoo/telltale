// A small website + API on two ports (= two origins), and a WebSocket endpoint.
import { createServer } from "node:http";
import { createHash } from "node:crypto";

const PAGE = `<!doctype html><title>e2e</title><script>
  // Runs as early as page code can: everything it can see, a hostile page can.
  window.leaks = [];
  addEventListener("message", (e) => leaks.push(JSON.stringify(e.data)));
  const spy = document.dispatchEvent;
  document.dispatchEvent = function (e) { leaks.push(e.type + ":" + e.detail); return spy.call(this, e); };
  document.addEventListener("telltale:channel", (e) => leaks.push("channel:" + e.detail));
  spy.call(document, new CustomEvent("telltale:hello"));
</script><iframe src="/frame"></iframe>`;

const websocketAccept = (key) => createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
const wsFrame = (opcode, payload) => Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);

export async function startSite() {
  const state = { broken: false };
  const json = (res, body, headers = {}) => { res.writeHead(200, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  const api = createServer((req, res) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); res.end(); return; }
    json(res, { from: "api" }, cors);
  });
  const site = createServer((req, res) => {
    const path = req.url.split("?")[0];
    const html = (body) => { res.writeHead(200, { "content-type": "text/html" }); res.end(body); };
    if (path === "/") return html(PAGE);
    if (path === "/frame") return html(`<script>fetch("/api/in-frame")</script>`);
    if (path === "/worker.js") { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(`fetch("/api/in-worker").then(() => postMessage("done"))`); }
    if (path === "/api/users/7") {
      const user = { id: 7, role: "admin", tags: [{ note: "a" }, { note: "b" }] };
      return json(res, state.broken ? { id: "7", role: "owner", tags: [{ note: "a" }, { note: null }] } : user);
    }
    return json(res, { path });
  });
  site.on("upgrade", (req, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${websocketAccept(req.headers["sec-websocket-key"])}\r\n\r\n`);
    socket.write(wsFrame(1, Buffer.from(`{"type":"text-frame","n":1}`)));
    socket.write(wsFrame(2, Buffer.from([0x81, 0xa4, 0x74, 0x79, 0x70, 0x65, 0xa3, 0x62, 0x69, 0x6e])));    // msgpack {type:"bin"}
    socket.on("error", () => {});
  });
  const listen = (s) => new Promise((r) => { s.listen(0, "127.0.0.1", () => r(s.address().port)); });
  const [sitePort, apiPort] = await Promise.all([listen(site), listen(api)]);
  return { state, origin: `http://127.0.0.1:${sitePort}`, api: `http://127.0.0.1:${apiPort}`,
    close: () => { for (const s of [site, api]) { s.closeAllConnections(); s.close(); } } };
}
