// Telltale — gRPC-web framing + structural protobuf shapes (B5).
//
// We can't decode protobuf field NAMES without the .proto descriptors, but we
// don't need them: drift detection only cares about structure. The wire format
// gives us field numbers and wire types, which is enough to catch "field 4
// vanished" or "field 2 went from varint to string" — the same breakage classes
// we catch on JSON. Field numbers become the child keys, so every downstream
// consumer (inference, drift, export) works unchanged.
//
// Framing (gRPC-web): repeated [1-byte flag][4-byte big-endian length][payload].
// flag 0x00 = data frame, 0x80 = trailer frame (headers, not a message).

const MAX_PROTO_DEPTH = 8;
const MAX_FIELDS = 200;
const MAX_BYTES = 512 * 1024;

export const isGrpcWeb = (ct) => !!ct && /application\/grpc(-web)?/i.test(ct);
export const isGrpcWebText = (ct) => !!ct && /grpc-web-text/i.test(ct);
export const isGrpcWebJson = (ct) => !!ct && /grpc-web\+json/i.test(ct);

// gRPC method paths are already stable and never contain ids.
export function grpcPathOf(url) {
  try { return new URL(url).pathname; } catch { return String(url || "/"); }
}

// ---- frame parsing ---------------------------------------------------------
/**
 * @param {Uint8Array} bytes
 * @returns {Array<{flag:number, payload:Uint8Array}>|null} null when malformed
 */
export function parseFrames(bytes) {
  if (!bytes || !bytes.length) return [];
  const frames = [];
  let pos = 0;
  while (pos + 5 <= bytes.length) {
    const flag = bytes[pos];
    const len = (bytes[pos + 1] << 24 | bytes[pos + 2] << 16 | bytes[pos + 3] << 8 | bytes[pos + 4]) >>> 0;
    pos += 5;
    if (len > MAX_BYTES || pos + len > bytes.length) return null;   // truncated / not gRPC-web
    frames.push({ flag, payload: bytes.subarray(pos, pos + len) });
    pos += len;
    if (frames.length > 64) break;
  }
  if (pos !== bytes.length && frames.length === 0) return null;
  return frames;
}

// ---- protobuf wire format -> shape node ------------------------------------
function readVarint(buf, pos) {
  let result = 0, shift = 0, bytesRead = 0;
  while (pos + bytesRead < buf.length) {
    const b = buf[pos + bytesRead++];
    result += (b & 0x7f) * Math.pow(2, shift);
    shift += 7;
    if (!(b & 0x80)) return [result, pos + bytesRead];
    if (bytesRead > 10) return null;                                 // varint too long
  }
  return null;                                                       // truncated
}

// A byte run we're willing to call a string: valid UTF-8, no control bytes.
// Control bytes are what distinguish an embedded message (whose tag bytes are
// low) from human-readable text, so this check is also the message/string
// discriminator — and it's content-independent enough to stay stable across
// samples, which matters because a flip-flopping type would be false drift.
function looksLikeText(buf) {
  if (!buf.length) return true;
  for (let i = 0; i < buf.length; i++) if (buf[i] < 0x20 && buf[i] !== 0x09) return false;
  try {
    const s = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return typeof s === "string";
  } catch { return false; }
}

function unifyRepeated(existing, next) {
  if (!existing) return next;
  if (existing.type === "array") {
    // Keep the first element shape; a heterogeneous repeated field surfaces as
    // a union at the element level.
    if (existing.element && existing.element.type !== next.type) {
      existing.element = { type: "union", of: [existing.element.type, next.type] };
    }
    return existing;
  }
  return { type: "array", len: 2, element: existing.type === next.type ? existing : { type: "union", of: [existing.type, next.type] } };
}

/**
 * Structural shape of a protobuf message. Returns null when the bytes are not
 * a well-formed message (so callers can fall back to bytes/parseError).
 * @param {Uint8Array} buf
 */
export function protoShape(buf, depth = 0) {
  if (depth > MAX_PROTO_DEPTH) return { type: "object", capped: true };
  if (!buf) return null;
  const children = {};
  let pos = 0, fields = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) return null;
    const [tagVal, afterTag] = tag;
    const fieldNo = Math.floor(tagVal / 8);
    const wire = tagVal % 8;
    if (fieldNo < 1 || fieldNo > 536870911) return null;
    pos = afterTag;
    let node;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return null;
      node = { type: "number", int: true };
      pos = v[1];
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      node = { type: "number", int: false, bits: 32 };
      pos += 4;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      node = { type: "number", int: false, bits: 64 };
      pos += 8;
    } else if (wire === 2) {
      const l = readVarint(buf, pos);
      if (!l) return null;
      const [len, afterLen] = l;
      if (afterLen + len > buf.length) return null;
      const sub = buf.subarray(afterLen, afterLen + len);
      if (looksLikeText(sub)) {
        node = { type: "string" };
      } else {
        const nested = protoShape(sub, depth + 1);
        node = nested && Object.keys(nested.children || {}).length
          ? nested
          : { type: "string", fmt: "bytes" };
      }
      pos = afterLen + len;
    } else {
      return null;                                    // groups (3/4) / reserved
    }
    const key = String(fieldNo);
    children[key] = unifyRepeated(children[key], node);
    if (++fields > MAX_FIELDS) { break; }
  }
  if (!fields) return null;
  return { type: "object", children };
}

/**
 * Turn a raw gRPC-web response body into a shape node.
 * @param {Uint8Array} bytes decoded body (base64 already undone for -text)
 * @param {string} contentType
 * @returns {{shape?:object, json?:unknown, frames:number, parseError?:boolean}}
 */
export function grpcShape(bytes, contentType) {
  const frames = parseFrames(bytes);
  if (frames === null) return { frames: 0, parseError: true };
  const data = frames.filter((f) => (f.flag & 0x80) === 0 && f.payload.length);
  if (!data.length) return { frames: frames.length };
  const first = data[0].payload;
  if (isGrpcWebJson(contentType)) {
    try {
      const text = new TextDecoder().decode(first);
      return { json: JSON.parse(text), frames: data.length };
    } catch { return { frames: data.length, parseError: true }; }
  }
  const shape = protoShape(first);
  if (!shape) return { frames: data.length, parseError: true };
  return { shape, frames: data.length };
}

// Decode a base64 body (grpc-web-text) into bytes. Returns null on bad input.
export function b64ToBytes(b64) {
  try {
    const bin = atob(String(b64).replace(/\s+/g, ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}
