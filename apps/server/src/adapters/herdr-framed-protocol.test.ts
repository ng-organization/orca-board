import { expect, it } from "vitest";
import {
  HERDR_FRAME_AUTOMATIC_INPUT,
  HERDR_FRAME_CLOSE,
  HERDR_FRAME_CREDIT,
  HERDR_FRAME_DATA,
  HERDR_FRAME_RESIZE,
  HerdrFramedParser,
  MAX_HERDR_FRAME_BYTES,
  decodeHerdrResizePayload,
  encodeHerdrCreditPayload,
  encodeHerdrFrame,
  encodeHerdrResizePayload,
  parseHerdrCloseReason,
  type HerdrDecodedFrame,
} from "./herdr-framed-protocol.ts";

it("parses hello line and split binary frames delivered in arbitrary chunks", () => {
  const helloLines: string[] = [];
  const frames: HerdrDecodedFrame[] = [];
  const errors: string[] = [];
  const parser = new HerdrFramedParser({
    onHelloLine: (line) => { helloLines.push(line); },
    onFrame: (frame) => { frames.push(frame); },
    onProtocolError: (reason) => { errors.push(reason); },
  });

  const resizePayload = encodeHerdrResizePayload(113, 37);
  const wire = Buffer.concat([
    Buffer.from('{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n', "utf8"),
    encodeHerdrFrame(1, HERDR_FRAME_RESIZE, resizePayload),
    encodeHerdrFrame(1, HERDR_FRAME_DATA, Buffer.from("\x1b[31mred\x1b[0m", "utf8")),
    encodeHerdrFrame(1, HERDR_FRAME_CLOSE, Buffer.from('{"reason":"exited","exit_code":0}', "utf8")),
  ]);

  for (let offset = 0; offset < wire.length; offset += 7) {
    parser.push(wire.subarray(offset, offset + 7));
  }

  expect(errors).toEqual([]);
  expect(helloLines).toEqual(['{"jsonrpc":"2.0","id":0,"result":{"framed":true}}']);
  expect(frames).toHaveLength(3);
  expect(decodeHerdrResizePayload(frames[0]?.payload ?? Buffer.alloc(0))).toEqual({ cols: 113, rows: 37 });
  expect(frames[1]?.kind).toBe(HERDR_FRAME_DATA);
  expect(frames[1]?.payload.toString("utf8")).toBe("\x1b[31mred\x1b[0m");
  expect(frames[2]?.kind).toBe(HERDR_FRAME_CLOSE);
  expect(parseHerdrCloseReason(frames[2]?.payload ?? Buffer.alloc(0))).toBe("exited");
});

it("encodes credit and resize payloads, validates bounds, extracts close reasons, and rejects oversized frames", () => {
  const creditFrame = encodeHerdrFrame(3, HERDR_FRAME_CREDIT, encodeHerdrCreditPayload(65536));
  expect(creditFrame.readUInt32LE(0)).toBe(3);
  expect(creditFrame.readUInt8(4)).toBe(HERDR_FRAME_CREDIT);
  expect(creditFrame.readUInt32LE(5)).toBe(4);
  expect(creditFrame.readUInt32LE(9)).toBe(65536);

  expect(HERDR_FRAME_AUTOMATIC_INPUT).toBe(6);
  expect(decodeHerdrResizePayload(encodeHerdrResizePayload(148, 40))).toEqual({ cols: 148, rows: 40 });
  expect(decodeHerdrResizePayload(encodeHerdrResizePayload(65535, 1))).toEqual({ cols: 65535, rows: 1 });
  expect(() => encodeHerdrResizePayload(0, 24)).toThrow(RangeError);
  expect(() => encodeHerdrResizePayload(80, 65536)).toThrow(RangeError);
  expect(() => encodeHerdrResizePayload(80.5, 24)).toThrow(RangeError);

  expect(decodeHerdrResizePayload(Buffer.alloc(3))).toBeNull();
  expect(decodeHerdrResizePayload(Buffer.from([0, 0, 24, 0]))).toBeNull();

  expect(parseHerdrCloseReason(Buffer.alloc(0))).toBe("closed");
  expect(parseHerdrCloseReason(Buffer.from('{"reason":"holder_lost"}', "utf8"))).toBe("holder_lost");
  expect(parseHerdrCloseReason(Buffer.from('"removed"', "utf8"))).toBe("removed");
  expect(parseHerdrCloseReason(Buffer.from("signaled", "utf8"))).toBe("signaled");

  const errors: string[] = [];
  const parser = new HerdrFramedParser({
    onHelloLine: () => undefined,
    onFrame: () => undefined,
    onProtocolError: (reason) => { errors.push(reason); },
  });
  const badHeader = Buffer.alloc(9);
  badHeader.writeUInt32LE(1, 0);
  badHeader.writeUInt8(HERDR_FRAME_DATA, 4);
  badHeader.writeUInt32LE(MAX_HERDR_FRAME_BYTES + 1, 5);
  parser.push(Buffer.concat([Buffer.from('{"result":{"framed":true}}\n', "utf8"), badHeader]));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("exceeded limit");
});
