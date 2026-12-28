import { describe, it, expect, vi } from "vitest";
import { binaryDecoder, decodeMsgpack, bytesToJSON } from "../../extension/src/lib/binary.js";
import { protoShape } from "../../extension/src/lib/grpc.js";

const u8 = (...b) => Uint8Array.from(b);
const text = (s) => new TextEncoder().encode(s);

describe("decodeMsgpack", () => {
  it.each([
    [[0x82, 0xa1, 0x61, 0x01, 0xa1, 0x62, 0xc3], { a: 1, b: true }],
    [[0x93, 0xff, 0xcc, 0xc8, 0xcd, 0x01, 0x00], [-1, 200, 256]],
    [[0x91, 0xd1, 0xff, 0x00], [-256]],
    [[0x92, 0xc0, 0xc2], [null, false]],
    [[0x91, 0xcb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0], [1.5]],
    [[0x91, 0xd9, 0x02, 0x68, 0x69], ["hi"]],
    [[0xde, 0x00, 0x01, 0xa1, 0x6b, 0xdc, 0x00, 0x01, 0x07], { k: [7] }],
  ])("should decode %j", (bytes, value) => expect(decodeMsgpack(u8(...bytes))).toEqual(value));

  it("should reject truncated, trailing and reserved bytes", () => {
    expect(() => decodeMsgpack(u8(0xa5, 0x61))).toThrow();
    expect(() => decodeMsgpack(u8(0x01, 0x02))).toThrow(/trailing/);
    expect(() => decodeMsgpack(u8(0xc1))).toThrow(/reserved/);
    expect(() => decodeMsgpack(u8(...Array(64).fill(0x91), 1))).toThrow(/deep/);
  });
  it("should treat binary and extension payloads as opaque", () => {
    expect(decodeMsgpack(u8(0x91, 0xc4, 0x02, 1, 2))[0]).toHaveLength(65);
    expect(decodeMsgpack(u8(0x91, 0xd4, 1, 2))[0]).toHaveLength(65);
  });
});

describe("binaryDecoder", () => {
  it("should recognise JSON sent as bytes", () => {
    expect(binaryDecoder(protoShape).push(text('{"a":1}'))).toEqual([{ value: { a: 1 } }]);
    expect(bytesToJSON(text("{nope"))).toBeNull();
  });
  it("should stick with MessagePack once identified, and give up if it stops parsing", () => {
    const d = binaryDecoder(protoShape);
    expect(d.push(u8(0x81, 0xa1, 0x61, 0x01))).toEqual([{ value: { a: 1 } }]);
    expect(d.push(u8(0xc1))).toEqual([]);
    expect(d.failed).toBe(true);
  });
  it("should believe protobuf only after several consistent frames", () => {
    const d = binaryDecoder(protoShape);
    const frame = u8(0x08, 0x2a);
    for (let i = 0; i < 4; i++) expect(d.push(frame)).toEqual([]);
    expect(d.push(frame)).toHaveLength(5);
    expect(d.push(frame)[0].shape.children["1"].type).toBe("number");
  });
  it("should report unrecognisable data once and stop trying", () => {
    const proto = vi.fn(() => null), d = binaryDecoder(proto);
    d.push(u8(0xc1, 0xff)); d.push(u8(0xc1, 0xff));
    expect(d.failed).toBe(true);
    expect(proto).toHaveBeenCalledTimes(1);
  });
});
