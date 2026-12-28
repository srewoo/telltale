// Telltale — binary WebSocket frames. A socket's encoding is not announced, so
// it is identified from the frames: JSON text in a binary frame, MessagePack,
// or protobuf (structure only). Anything else is reported as a visible gap.

const MAX_FRAME = 512 * 1024;
// Almost any short byte string parses as protobuf by accident, so that guess
// must survive several frames before it is believed.
const PROTO_PROOF = 5;

export function bytesToJSON(bytes) {
  const first = bytes[0];
  if (first !== 0x7b && first !== 0x5b) return null;           // { or [
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return null; }
}

/** Decode one MessagePack value; throws unless it consumes the input exactly. */
export function decodeMsgpack(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = new TextDecoder("utf-8", { fatal: true });
  let pos = 0;
  const take = (n) => { const at = pos; pos += n; if (pos > bytes.length) throw new RangeError("truncated"); return at; };
  const str = (n) => { const at = take(n); return text.decode(bytes.subarray(at, at + n)); };
  const uint = (size) => {
    const at = take(size);
    return size === 1 ? view.getUint8(at) : size === 2 ? view.getUint16(at) : size === 4 ? view.getUint32(at) : Number(view.getBigUint64(at));
  };
  const int = (size) => {
    const at = take(size);
    return size === 1 ? view.getInt8(at) : size === 2 ? view.getInt16(at) : size === 4 ? view.getInt32(at) : Number(view.getBigInt64(at));
  };
  const list = (n, depth) => { const out = []; for (let i = 0; i < n; i++) out.push(value(depth + 1)); return out; };
  const map = (n, depth) => {
    const out = {};
    for (let i = 0; i < n; i++) {
      const k = value(depth + 1);
      if (typeof k !== "string" && typeof k !== "number") throw new TypeError("unusual key");
      if (k !== "__proto__") out[k] = value(depth + 1); else value(depth + 1);
    }
    return out;
  };
  const opaque = (n) => { take(n); return "\u0000".repeat(65); };   // binary: a string with no sampled value

  function value(depth) {
    if (depth > 32) throw new RangeError("too deep");
    const b = uint(1);
    if (b < 0x80) return b;
    if (b < 0x90) return map(b & 15, depth);
    if (b < 0xa0) return list(b & 15, depth);
    if (b < 0xc0) return str(b & 31);
    if (b >= 0xe0) return b - 256;
    switch (b) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: case 0xc5: case 0xc6: return opaque(uint(1 << (b - 0xc4)));
      case 0xc7: case 0xc8: case 0xc9: return opaque(uint(1 << (b - 0xc7)) + 1);
      case 0xca: return view.getFloat32(take(4));
      case 0xcb: return view.getFloat64(take(8));
      case 0xcc: case 0xcd: case 0xce: case 0xcf: return uint(1 << (b - 0xcc));
      case 0xd0: case 0xd1: case 0xd2: case 0xd3: return int(1 << (b - 0xd0));
      case 0xd4: case 0xd5: case 0xd6: case 0xd7: case 0xd8: return opaque((1 << (b - 0xd4)) + 1);
      case 0xd9: case 0xda: case 0xdb: return str(uint(1 << (b - 0xd9)));
      case 0xdc: case 0xdd: return list(uint(b === 0xdc ? 2 : 4), depth);
      case 0xde: case 0xdf: return map(uint(b === 0xde ? 2 : 4), depth);
      default: throw new TypeError("reserved byte");
    }
  }
  const out = value(0);
  if (pos !== bytes.length) throw new RangeError("trailing bytes");
  return out;
}

function msgpackValue(bytes) {
  try { const v = decodeMsgpack(bytes); return v && typeof v === "object" ? v : null; } catch { return null; }
}

/**
 * Per-socket, per-direction decoder. Each call returns the frames that became
 * usable: `{ value }` for decoded data, `{ shape }` for protobuf structure.
 * `failed` turns true once the encoding proves unrecognisable.
 * @param {(bytes: Uint8Array) => object|null} protoShapeOf
 */
export function binaryDecoder(protoShapeOf) {
  let codec = null, pending = [], failed = false;
  const fail = () => { failed = true; pending = []; return []; };

  function push(bytes) {
    if (failed || !bytes.length || bytes.length > MAX_FRAME) return [];
    if (codec !== "proto") {
      const json = codec === "msgpack" ? null : bytesToJSON(bytes);
      if (json) { codec = "json"; return [{ value: json }]; }
      const packed = codec === "json" ? null : msgpackValue(bytes);
      if (packed) { codec = "msgpack"; return [{ value: packed }]; }
      if (codec) return fail();
    }
    const shape = protoShapeOf(bytes);
    if (!shape) return fail();
    if (codec === "proto") return [{ shape }];
    pending.push({ shape });
    if (pending.length < PROTO_PROOF) return [];
    codec = "proto";
    return pending.splice(0);
  }
  return { push, get failed() { return failed; } };
}
