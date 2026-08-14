// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  isGrpcWeb, isGrpcWebText, isGrpcWebJson, grpcPathOf,
  parseFrames, protoShape, grpcShape, b64ToBytes,
} from "../../extension/src/lib/grpc.js";

// ---- tiny protobuf encoder, just enough to build fixtures ------------------
const varint = (n) => {
  const out = [];
  do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n);
  return out;
};
const tag = (field, wire) => varint((field << 3) | wire);
const pVarint = (field, n) => [...tag(field, 0), ...varint(n)];
const pString = (field, s) => {
  const bytes = [...new TextEncoder().encode(s)];
  return [...tag(field, 2), ...varint(bytes.length), ...bytes];
};
const pBytes = (field, arr) => [...tag(field, 2), ...varint(arr.length), ...arr];
const pFixed32 = (field, n) => [...tag(field, 5), n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255];
const pFixed64 = (field) => [...tag(field, 1), 0, 0, 0, 0, 0, 0, 0, 0];
const frame = (payload, flag = 0) => {
  const n = payload.length;
  return [flag, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255, ...payload];
};
const u8 = (arr) => new Uint8Array(arr);

describe("content-type detection", () => {
  it("should recognise gRPC-web variants", () => {
    expect(isGrpcWeb("application/grpc-web+proto")).toBe(true);
    expect(isGrpcWeb("application/grpc-web-text")).toBe(true);
    expect(isGrpcWeb("application/grpc")).toBe(true);
    expect(isGrpcWeb("application/json")).toBe(false);
    expect(isGrpcWeb("")).toBe(false);
    expect(isGrpcWeb(null)).toBe(false);
  });
  it("should distinguish the text and json encodings", () => {
    expect(isGrpcWebText("application/grpc-web-text")).toBe(true);
    expect(isGrpcWebText("application/grpc-web+proto")).toBe(false);
    expect(isGrpcWebJson("application/grpc-web+json")).toBe(true);
    expect(isGrpcWebJson("application/grpc-web+proto")).toBe(false);
  });
  it("should extract the gRPC method path", () => {
    expect(grpcPathOf("https://api.example.com/pkg.UserService/GetUser")).toBe("/pkg.UserService/GetUser");
    expect(grpcPathOf("not a url")).toBe("not a url");
  });
});

describe("frame parsing", () => {
  it("should split length-prefixed frames", () => {
    const bytes = u8([...frame(pVarint(1, 7)), ...frame([1, 2, 3], 0x80)]);
    const frames = parseFrames(bytes);
    expect(frames).toHaveLength(2);
    expect(frames[0].flag).toBe(0);
    expect(frames[1].flag).toBe(0x80);       // trailer
  });

  it("should return an empty list for an empty body", () => {
    expect(parseFrames(u8([]))).toEqual([]);
    expect(parseFrames(null)).toEqual([]);
  });

  it("should reject a truncated frame rather than guess", () => {
    expect(parseFrames(u8([0, 0, 0, 0, 50, 1, 2]))).toBeNull();
  });

  it("should reject a body that isn't framed at all", () => {
    expect(parseFrames(u8([...new TextEncoder().encode("<html>not grpc at all</html>")]))).toBeNull();
  });
});

describe("protobuf wire-format shapes", () => {
  it("should map each wire type to a structural node", () => {
    const s = protoShape(u8([...pVarint(1, 42), ...pString(2, "hello"), ...pFixed32(3, 7), ...pFixed64(4)]));
    expect(s.type).toBe("object");
    expect(s.children["1"]).toMatchObject({ type: "number", int: true });
    expect(s.children["2"]).toMatchObject({ type: "string" });
    expect(s.children["3"]).toMatchObject({ type: "number", bits: 32 });
    expect(s.children["4"]).toMatchObject({ type: "number", bits: 64 });
  });

  it("should recurse into a nested message", () => {
    const inner = [...pVarint(1, 5), ...pString(2, "deep")];
    const s = protoShape(u8([...pBytes(3, inner)]));
    expect(s.children["3"].type).toBe("object");
    expect(s.children["3"].children["2"]).toMatchObject({ type: "string" });
  });

  it("should treat a repeated field as an array", () => {
    const s = protoShape(u8([...pString(1, "a"), ...pString(1, "b")]));
    expect(s.children["1"].type).toBe("array");
    expect(s.children["1"].element).toMatchObject({ type: "string" });
  });

  it("should call unprintable non-message bytes a byte string", () => {
    const s = protoShape(u8([...pBytes(1, [0x01, 0x02, 0xff, 0xfe])]));
    expect(s.children["1"]).toMatchObject({ type: "string", fmt: "bytes" });
  });

  it("should reject malformed input instead of inventing a shape", () => {
    expect(protoShape(u8([0x08]))).toBeNull();                 // varint tag, no value
    expect(protoShape(u8([0x1c]))).toBeNull();                 // wire type 4 (group)
    expect(protoShape(u8([0x12, 0x50, 0x01]))).toBeNull();     // length exceeds buffer
    expect(protoShape(u8([]))).toBeNull();                     // no fields
    expect(protoShape(null)).toBeNull();
  });

  it("should produce a STABLE shape across samples with different values", () => {
    // Drift detection is worthless if the same message shape decodes
    // differently depending on payload content.
    const a = protoShape(u8([...pVarint(1, 1), ...pString(2, "alice")]));
    const b = protoShape(u8([...pVarint(1, 999999), ...pString(2, "bartholomew-the-longer")]));
    expect(Object.keys(a.children)).toEqual(Object.keys(b.children));
    expect(a.children["2"].type).toBe(b.children["2"].type);
  });

  it("should cap recursion depth", () => {
    let payload = [...pVarint(1, 1)];
    for (let i = 0; i < 14; i++) payload = pBytes(1, payload);
    const s = protoShape(u8(payload));
    let node = s, depth = 0;
    while (node?.children?.["1"] && depth < 30) { node = node.children["1"]; depth++; }
    expect(depth).toBeLessThanOrEqual(10);
  });
});

describe("grpcShape", () => {
  it("should shape the first data frame and ignore trailers", () => {
    const bytes = u8([...frame([...pVarint(1, 1), ...pString(2, "x")]), ...frame([9, 9], 0x80)]);
    const r = grpcShape(bytes, "application/grpc-web+proto");
    expect(r.frames).toBe(1);
    expect(r.shape.children["2"].type).toBe("string");
  });

  it("should parse grpc-web+json frames as JSON", () => {
    const body = [...new TextEncoder().encode(JSON.stringify({ id: 1, ok: true }))];
    const r = grpcShape(u8(frame(body)), "application/grpc-web+json");
    expect(r.json).toEqual({ id: 1, ok: true });
  });

  it("should flag a malformed json frame", () => {
    const body = [...new TextEncoder().encode("{not json")];
    expect(grpcShape(u8(frame(body)), "application/grpc-web+json").parseError).toBe(true);
  });

  it("should flag an unframeable body", () => {
    expect(grpcShape(u8([0, 0, 0, 0, 99]), "application/grpc-web+proto").parseError).toBe(true);
  });

  it("should report zero data frames for a trailer-only response", () => {
    const r = grpcShape(u8(frame([1, 2], 0x80)), "application/grpc-web+proto");
    expect(r.shape).toBeUndefined();
    expect(r.frames).toBe(1);
  });
});

describe("b64ToBytes", () => {
  it("should decode base64 (grpc-web-text)", () => {
    const payload = frame(pVarint(1, 5));
    const b64 = Buffer.from(Uint8Array.from(payload)).toString("base64");
    expect([...b64ToBytes(b64)]).toEqual(payload);
  });
  it("should tolerate whitespace and reject garbage", () => {
    expect(b64ToBytes("AA AA")).toBeInstanceOf(Uint8Array);
    expect(b64ToBytes("!!!!")).toBeNull();
  });
});
