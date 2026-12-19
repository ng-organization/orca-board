// 附着帧通道边界测试（随 #765 同步更新）：
// 1. 低层 sendFrame 依然严厉拦截向非 0 通道直接发送 DATA（0）、AUTOMATIC_INPUT（6）或未知帧类型且不写出字节；
// 2. observe 模式（只看）的 HerdrAttachSession 不暴露 sendResize / sendInput；
// 3. 交互式附着（传 cols/rows）仅暴露受控的 sendInput 写出 HERDR_FRAME_DATA（kind=0），关闭后拒绝发送，且绝不发出 AUTOMATIC_INPUT（6）。
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { HerdrRpcError } from "./herdr-connection.ts";
import { HerdrFramedClient, type FramedTransportHandle } from "./herdr-framed-client.ts";
import {
  HERDR_FRAME_CLOSE,
  HERDR_FRAME_CREDIT,
  HERDR_FRAME_DATA,
  HERDR_FRAME_RESIZE,
  HerdrFramedParser,
  decodeHerdrResizePayload,
  encodeHerdrFrame,
  type HerdrDecodedFrame,
} from "./herdr-framed-protocol.ts";
import { createNoopLogger } from "./logger.ts";

const FRAME_AUTOMATIC_INPUT = 6;
const OBSERVE_SESSION_METHODS = new Set(["bind", "sendCredit", "close"]);
const INTERACTIVE_SESSION_METHODS = new Set(["bind", "sendCredit", "sendResize", "sendInput", "close"]);
const FORBIDDEN_SESSION_METHODS = [
  "write",
  "send",
  "sendData",
  "sendKeys",
  "sendText",
  "sendAutomaticInput",
] as const;

const AttachRpcRequestSchema = z.object({
  id: z.number().int(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

interface FramedClientHarness {
  readonly client: HerdrFramedClient;
  readonly writes: Array<Buffer | string>;
  readonly outboundFrames: HerdrDecodedFrame[];
  emitStdout(chunk: Buffer | string): void;
  sendHelloOk(): void;
  replyAttach(id: number, channel: number, cols: number, rows: number): void;
}

function createHarness(): FramedClientHarness {
  const writes: Array<Buffer | string> = [];
  const outboundFrames: HerdrDecodedFrame[] = [];
  const outboundParser = new HerdrFramedParser({
    onHelloLine: () => undefined,
    onFrame: (frame) => { outboundFrames.push(frame); },
    onProtocolError: (reason) => { throw new Error(`Unexpected outbound framed protocol error: ${reason}`); },
  });
  const holder: { onStdout: ((chunk: Buffer) => void) | null } = { onStdout: null };

  const client = new HerdrFramedClient({
    openTransport: (cbs): FramedTransportHandle => {
      holder.onStdout = cbs.onStdout;
      return {
        write: (chunk) => {
          writes.push(chunk);
          outboundParser.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        },
        close: () => Promise.resolve(),
      };
    },
    createRpcError: (code, msg, data) => new HerdrRpcError(code, msg, data),
    assertMethodAllowed: () => undefined,
    logger: createNoopLogger(),
  });

  const emitStdout = (chunk: Buffer | string): void => {
    holder.onStdout?.(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  };

  return {
    client,
    writes,
    outboundFrames,
    emitStdout,
    sendHelloOk: () => { emitStdout('{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n'); },
    replyAttach: (id, channel, cols, rows) => {
      const reply = { jsonrpc: "2.0", id, result: { channel, terminal: { address: "t1", cols, rows, state: "live" } } };
      emitStdout(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(JSON.stringify(reply), "utf8")));
    },
  };
}

function findForbiddenNonInputFrames(frames: readonly HerdrDecodedFrame[]): readonly string[] {
  const violations: string[] = [];
  for (const frame of frames) {
    if (frame.channel === 0) continue;
    if (
      frame.kind === FRAME_AUTOMATIC_INPUT ||
      (frame.kind !== HERDR_FRAME_DATA &&
        frame.kind !== HERDR_FRAME_CREDIT &&
        frame.kind !== HERDR_FRAME_CLOSE &&
        frame.kind !== HERDR_FRAME_RESIZE)
    ) {
      violations.push(`channel=${String(frame.channel)} kind=${String(frame.kind)}`);
    }
  }
  return violations;
}

function readCallable(target: object, name: string): (...args: unknown[]) => unknown {
  const value: unknown = Reflect.get(target, name);
  if (typeof value !== "function") throw new Error(`Expected method "${name}" to be a function`);
  return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
}

async function attachWithParams(
  h: FramedClientHarness,
  params: Readonly<Record<string, unknown>>,
  channel: number,
  cols: number,
  rows: number,
): Promise<{ readonly rpcReq: z.infer<typeof AttachRpcRequestSchema>; readonly session: object }> {
  const pending: unknown = readCallable(h.client, "attach")(params);
  if (!(pending instanceof Promise)) throw new Error("attach did not return a Promise");
  await Promise.resolve();
  const reqFrame = h.outboundFrames.findLast((frame) => frame.channel === 0 && frame.kind === HERDR_FRAME_DATA);
  if (reqFrame === undefined) throw new Error("Expected terminal.attach RPC frame on channel 0");
  const rpcReq = parseJson(reqFrame.payload.toString("utf8"), AttachRpcRequestSchema);
  h.replyAttach(rpcReq.id, channel, cols, rows);
  const session: unknown = await pending;
  if (typeof session !== "object" || session === null) throw new Error("attach did not resolve to an object");
  return { rpcReq, session };
}

it("故意调用低层 sendFrame 向非 0 通道发 DATA（0）、AUTOMATIC_INPUT（6）或未知帧类型会直接抛错且不写出任何字节", () => {
  const h = createHarness();
  h.sendHelloOk();
  const sendFrame = readCallable(h.client, "sendFrame");
  const writesBefore = h.writes.length;

  expect(() => sendFrame(1, HERDR_FRAME_DATA, Buffer.from("echo hi\n", "utf8"))).toThrow();
  expect(h.writes).toHaveLength(writesBefore);

  expect(() => sendFrame(1, FRAME_AUTOMATIC_INPUT, Buffer.from("\x1b[I", "utf8"))).toThrow();
  expect(h.writes).toHaveLength(writesBefore);

  expect(() => sendFrame(2, 99, Buffer.from("bad", "utf8"))).toThrow();
  expect(h.writes).toHaveLength(writesBefore);
});

it("observe 模式不暴露 sendInput 与 sendResize", async () => {
  const h = createHarness();
  h.sendHelloOk();
  const observed = await attachWithParams(h, { terminal: "t1" }, 2, 80, 24);
  expect(observed.rpcReq.params).toMatchObject({ terminal: "t1", observe: true });
  const observeMethods = Object.keys(observed.session).filter(
    (key) => typeof Reflect.get(observed.session, key) === "function",
  );
  expect(observeMethods.every((name) => OBSERVE_SESSION_METHODS.has(name))).toBe(true);
  expect(observeMethods).not.toContain("sendInput");
  expect(observeMethods).not.toContain("sendResize");
  readCallable(observed.session, "close")();
});

it("交互式附着仅通过受控 sendInput 写出 DATA 帧，关闭后拒绝发送且零 AUTOMATIC_INPUT 帧", async () => {
  const h = createHarness();
  h.sendHelloOk();
  const { rpcReq, session } = await attachWithParams(h, { terminal: "t1", cols: 42, rows: 30 }, 3, 42, 30);
  expect(rpcReq.method).toBe("terminal.attach");
  expect(rpcReq.params).toMatchObject({ terminal: "t1", cols: 42, rows: 30, observe: false, resize_notifications: true });

  const methodNames = Object.keys(session).filter((key) => typeof Reflect.get(session, key) === "function");
  for (const forbidden of FORBIDDEN_SESSION_METHODS) expect(methodNames).not.toContain(forbidden);
  expect(methodNames.every((name) => INTERACTIVE_SESSION_METHODS.has(name))).toBe(true);

  readCallable(session, "sendCredit")(128);
  readCallable(session, "sendResize")(64, 28);
  expect(h.outboundFrames.filter((f) => f.channel === 3 && f.kind === HERDR_FRAME_DATA)).toHaveLength(0);

  readCallable(session, "sendInput")(Buffer.from("ls -la\r", "utf8"));
  readCallable(session, "sendInput")(Buffer.alloc(0));
  readCallable(session, "close")();
  expect(() => readCallable(session, "sendInput")(Buffer.from("after-close", "utf8"))).toThrow();

  const resizeFrames = h.outboundFrames.filter((f) => f.channel === 3 && f.kind === HERDR_FRAME_RESIZE);
  expect(resizeFrames).toHaveLength(1);
  expect(decodeHerdrResizePayload(resizeFrames[0]?.payload ?? Buffer.alloc(0))).toEqual({ cols: 64, rows: 28 });
  const dataFrames = h.outboundFrames.filter((f) => f.channel === 3 && f.kind === HERDR_FRAME_DATA);
  expect(dataFrames.map((f) => f.payload.toString("utf8"))).toEqual(["ls -la\r"]);
  expect(findForbiddenNonInputFrames(h.outboundFrames)).toEqual([]);

  const injected: readonly HerdrDecodedFrame[] = [
    { channel: 3, kind: FRAME_AUTOMATIC_INPUT, payload: Buffer.from("auto", "utf8") },
    { channel: 3, kind: 99, payload: Buffer.from("unknown", "utf8") },
  ];
  expect(findForbiddenNonInputFrames(injected)).toEqual(["channel=3 kind=6", "channel=3 kind=99"]);
});
