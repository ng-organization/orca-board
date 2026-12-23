import { beforeAll, expect, it } from "vitest";
import { createAskpassFrameDecoder } from "./askpass-frame-decoder.ts";
import {
  encodeAskpassControlFrame,
  encodeAskpassPasswordFrame,
  resolveAskpassSocketPath,
  type AskpassControlMessage,
} from "./askpass-wire.ts";

const PASSWORD = "假密码-Pa ss$1";
const passwordBytes = (): Buffer => Buffer.from(PASSWORD, "utf8");
const isWiped = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);

const MESSAGES: readonly AskpassControlMessage[] = [
  { v: 1, type: "open", program: "sudo", argv: ["写入", "$(x) \n"], cwd: "/work", reason: "演示", terminalId: null },
  { v: 1, type: "opened", sessionToken: "ab".repeat(32) },
  { v: 1, type: "outcome", requestId: "r1", outcome: "approved" },
  { v: 1, type: "claim", sessionToken: "ab".repeat(32), prompt: "密码：" },
  { v: 1, type: "pending", requestId: "r1", expiresAt: "2026-12-22T08:00:00.000Z" },
  { v: 1, type: "denied", reason: "expired" },
  { v: 1, type: "error", code: "BUSY" },
];

beforeAll(createAskpassFrameDecoder);

it("套接字放在状态目录的 askpass/ 下", () => {
  expect(resolveAskpassSocketPath("/state")).toBe("/state/askpass/askpass.sock");
});

it("帧的字节：1 字节类型、4 字节大端长度、正文", () => {
  expect([...encodeAskpassPasswordFrame(Buffer.from("ab"))]).toEqual([2, 0, 0, 0, 2, 97, 98]);
  const frame = encodeAskpassControlFrame({ v: 1, type: "error", code: "BUSY" });
  expect([frame.readUInt8(0), frame.readUInt32BE(1)]).toEqual([1, frame.length - 5]);
});

it("每种控制消息编码再解码都不变，一片里连着几帧也都认得", async () => {
  const decoder = await createAskpassFrameDecoder();
  const frames = decoder.push(Buffer.concat(MESSAGES.map(encodeAskpassControlFrame)));
  expect(frames).toEqual(MESSAGES.map((message) => ({ kind: "control", message })));
});

it("密码帧一个字节一个字节到也拼得回来，送来的分片里不留密码", async () => {
  const decoder = await createAskpassFrameDecoder();
  const chunks = [...encodeAskpassPasswordFrame(passwordBytes())].map((byte) => Buffer.of(byte));
  expect(chunks.flatMap((chunk) => decoder.push(chunk))).toEqual([{ kind: "password", password: passwordBytes() }]);
  expect(isWiped(Buffer.concat(chunks.slice(5)))).toBe(true);
});

it("密码收到一半就断开：dispose() 之后不再吐帧，分片也已清零", async () => {
  const decoder = await createAskpassFrameDecoder();
  const frame = encodeAskpassPasswordFrame(passwordBytes());
  const half = frame.subarray(0, 9);
  const rest = frame.subarray(9);
  expect(decoder.push(half)).toEqual([]);
  expect(isWiped(half.subarray(5))).toBe(true);
  decoder.dispose();
  expect(decoder.push(rest)).toEqual([]);
});

it("出错以前的帧照常交出，出错以后的一概不认", async () => {
  const decoder = await createAskpassFrameDecoder();
  const good = encodeAskpassControlFrame({ v: 1, type: "error", code: "BUSY" });
  expect(decoder.push(Buffer.concat([good, Buffer.from([9, 0, 0, 0, 1, 120]), good]))).toEqual([
    { kind: "control", message: { v: 1, type: "error", code: "BUSY" } },
    { kind: "invalid", code: "BAD_MESSAGE" },
  ]);
  expect(decoder.push(good)).toEqual([]);
});

it("不是 UTF-8 的不换成别的字放过去；没有版本号算不合格式，版本号不同另说", async () => {
  const decode = async (body: Buffer): Promise<unknown> => {
    const header = Buffer.from([1, 0, 0, 0, body.length]);
    return (await createAskpassFrameDecoder()).push(Buffer.concat([header, body]));
  };
  const claim = Buffer.from('{"v":1,"type":"claim","sessionToken":"t","prompt":"?"}');
  claim[claim.indexOf("?")] = 0xff;
  expect(await decode(claim)).toEqual([{ kind: "invalid", code: "BAD_MESSAGE" }]);
  expect(await decode(Buffer.from('{"type":"claim"}'))).toEqual([{ kind: "invalid", code: "BAD_MESSAGE" }]);
  expect(await decode(Buffer.from('{"v":2,"type":"new"}'))).toEqual([{ kind: "invalid", code: "VERSION_MISMATCH" }]);
});

it("空的、超长的密码不编码", () => {
  expect(() => encodeAskpassPasswordFrame(Buffer.alloc(0))).toThrow(RangeError);
  expect(() => encodeAskpassPasswordFrame(Buffer.alloc(1025, 1))).toThrow(RangeError);
  expect(encodeAskpassPasswordFrame(Buffer.alloc(1024, 1))).toHaveLength(1029);
});
