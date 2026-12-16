// 验收测试：#624 验收标准第 5 条——只读硬守卫：
// 1. 故意向 HerdrFramedClient 的非 0 附着通道发送 HERDR_FRAME_DATA（0）或 HERDR_FRAME_AUTOMATIC_INPUT（6）
//    时直接抛错且底层 transport 不写出任何字节；
// 2. HerdrAttachSession 不暴露任何写入终端输入的方法，正常接上仅允许控制与改大小帧，全流程抓帧无输入帧。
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
const ALLOWED_SESSION_METHODS = new Set(["bind", "sendCredit", "sendResize", "close"]);
const FORBIDDEN_INPUT_METHODS = [
  "write",
  "send",
  "sendData",
  "sendInput",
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
    onFrame: (frame) => {
      outboundFrames.push(frame);
    },
    onProtocolError: (reason) => {
      throw new Error(`Unexpected outbound framed protocol error: ${reason}`);
    },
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
    sendHelloOk: () => {
      emitStdout('{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n');
    },
    replyAttach: (id, channel, cols, rows) => {
      emitStdout(
        encodeHerdrFrame(
          0,
          HERDR_FRAME_DATA,
          Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { channel, terminal: { address: "t1", cols, rows, state: "live" } },
            }),
            "utf8",
          ),
        ),
      );
    },
  };
}

function findForbiddenAttachInputFrames(frames: readonly HerdrDecodedFrame[]): readonly string[] {
  const violations: string[] = [];
  for (const frame of frames) {
    if (frame.channel === 0) continue;
    if (
      frame.kind === HERDR_FRAME_DATA ||
      frame.kind === FRAME_AUTOMATIC_INPUT ||
      (frame.kind !== HERDR_FRAME_CREDIT &&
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
  if (typeof value !== "function") {
    throw new Error(`Expected method "${name}" to be a function`);
  }
  return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
}

async function attachWithParams(
  h: FramedClientHarness,
  params: Readonly<Record<string, unknown>>,
  channel: number,
  cols: number,
  rows: number,
): Promise<{ readonly rpcReq: z.infer<typeof AttachRpcRequestSchema>; readonly session: object }> {
  const methodName = typeof Reflect.get(h.client, "attach") === "function" ? "attach" : "attachObserve";
  const pending: unknown = readCallable(h.client, methodName)(params);
  if (!(pending instanceof Promise)) {
    throw new Error(`${methodName} did not return a Promise`);
  }
  await Promise.resolve();
  const reqFrame = h.outboundFrames.findLast(
    (frame) => frame.channel === 0 && frame.kind === HERDR_FRAME_DATA,
  );
  if (reqFrame === undefined) {
    throw new Error("Expected terminal.attach RPC frame on channel 0");
  }
  const rpcReq = parseJson(reqFrame.payload.toString("utf8"), AttachRpcRequestSchema);
  h.replyAttach(rpcReq.id, channel, cols, rows);
  const session: unknown = await pending;
  if (typeof session !== "object" || session === null) {
    throw new Error(`${methodName} did not resolve to an object`);
  }
  return { rpcReq, session };
}

it("第 5 条：故意向 HerdrFramedClient 非 0 通道发送 DATA（0）或 AUTOMATIC_INPUT（6）会直接抛错且不写出任何字节", () => {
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

it("第 5 条：HerdrAttachSession 不暴露输入写入方法，正常接上仅发出控制与 RESIZE 帧（含抓帧器反例自检）", async () => {
  const h = createHarness();
  h.sendHelloOk();

  const { rpcReq, session } = await attachWithParams(
    h,
    { terminal: "t1", cols: 42, rows: 30 },
    3,
    42,
    30,
  );
  expect(rpcReq.method).toBe("terminal.attach");
  expect(rpcReq.params).toMatchObject({
    terminal: "t1",
    cols: 42,
    rows: 30,
    observe: false,
    resize_notifications: true,
  });

  const methodNames = Object.keys(session).filter(
    (key) => typeof Reflect.get(session, key) === "function",
  );
  for (const forbidden of FORBIDDEN_INPUT_METHODS) {
    expect(methodNames).not.toContain(forbidden);
  }
  expect(methodNames.every((name) => ALLOWED_SESSION_METHODS.has(name))).toBe(true);
  expect(methodNames).toContain("sendResize");

  readCallable(session, "sendCredit")(128);
  readCallable(session, "sendResize")(64, 28);
  readCallable(session, "close")();

  const resizeFrames = h.outboundFrames.filter(
    (frame) => frame.channel === 3 && frame.kind === HERDR_FRAME_RESIZE,
  );
  expect(resizeFrames).toHaveLength(1);
  expect(decodeHerdrResizePayload(resizeFrames[0]?.payload ?? Buffer.alloc(0))).toEqual({
    cols: 64,
    rows: 28,
  });
  expect(findForbiddenAttachInputFrames(h.outboundFrames)).toEqual([]);

  // 反例自检：若假造非 0 通道的 DATA 或 AUTOMATIC_INPUT 帧，抓帧审计必须立刻报出违规。
  const injected: readonly HerdrDecodedFrame[] = [
    { channel: 3, kind: HERDR_FRAME_DATA, payload: Buffer.from("typed", "utf8") },
    { channel: 3, kind: FRAME_AUTOMATIC_INPUT, payload: Buffer.from("auto", "utf8") },
  ];
  expect(findForbiddenAttachInputFrames(injected)).toEqual(["channel=3 kind=0", "channel=3 kind=6"]);
});
