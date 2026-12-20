import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { ZodError } from "zod";
import {
  HERDR_FRAME_DATA,
  MAX_HERDR_FRAME_BYTES,
  encodeHerdrFrame,
} from "./adapters/herdr-framed-protocol.ts";
import { RealHcDesktopViewer, type ViewerProcess } from "./real-herdr-desktop-viewer-test-fixture.ts";

class InMemoryViewerHarness {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  private readonly emitter = new EventEmitter();
  readonly process: ViewerProcess;

  constructor() {
    this.process = {
      stdin: this.stdin,
      stdout: this.stdout,
      on: (event, listener) => { this.emitter.on(event, listener); },
      once: (event, listener) => { this.emitter.once(event, listener); },
      kill: () => true,
    };
  }

  sendHello(): void {
    this.stdout.write('{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n');
  }

  sendControlReply(id: number, result: unknown): void {
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }), "utf8");
    this.stdout.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, payload));
  }

  sendControlError(id: number, code: number, message: string): void {
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), "utf8");
    this.stdout.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, payload));
  }

  sendSubscriptionFrame(channel: number, messages: readonly unknown[]): void {
    const text = messages.map((m) => JSON.stringify(m)).join("\n") + "\n";
    this.stdout.write(encodeHerdrFrame(channel, HERDR_FRAME_DATA, Buffer.from(text, "utf8")));
  }

  waitForControlRequest(id: number): Promise<void> {
    return new Promise((resolve) => {
      let buf = Buffer.alloc(0);
      const onData = (chunk: Buffer): void => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.includes(`"id":${String(id)}`)) {
          this.stdin.off("data", onData);
          resolve();
        }
      };
      this.stdin.on("data", onData);
    });
  }

  emitClose(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emitter.emit("close", code, signal);
  }

  emitProcessError(err: Error): void {
    this.emitter.emit("error", err);
  }

  emitStdinError(err: Error): void {
    this.stdin.emit("error", err);
  }
}

async function createAttachedViewer(address = "t1"): Promise<{
  readonly harness: InMemoryViewerHarness;
  readonly viewer: RealHcDesktopViewer;
}> {
  const harness = new InMemoryViewerHarness();
  const viewer = new RealHcDesktopViewer("hc", {}, address, () => harness.process);
  harness.sendHello();
  const req1 = harness.waitForControlRequest(1);
  const attach = viewer.attachDesktop(148, 40);
  await req1;
  const req2 = harness.waitForControlRequest(2);
  harness.sendControlReply(1, { channel: 7, seq: 1, terminals: [] });
  await req2;
  const req3 = harness.waitForControlRequest(3);
  harness.sendControlReply(2, { channel: 8, terminal: { address, cols: 148, rows: 40 } });
  await req3;
  harness.sendControlReply(3, { cols: 148, rows: 40 });
  await attach;
  return { harness, viewer };
}

it("忽略 foreground、title、heartbeat、missed 和其他终端的 size 事件，只更新目标终端的有效 size", async () => {
  const { harness, viewer } = await createAttachedViewer("t1");
  try {
    harness.sendSubscriptionFrame(7, [
      { jsonrpc: "2.0", method: "heartbeat", params: { seq: 2 } },
      { jsonrpc: "2.0", method: "missed", params: { seq: 3, terminals: [] } },
      {
        jsonrpc: "2.0",
        method: "event",
        params: {
          seq: 4,
          type: "foreground",
          terminal: "t1",
          data: { argv: ["sleep", "60"], cwd: "/tmp", name: "sleep", pid: 123 },
        },
      },
      { jsonrpc: "2.0", method: "event", params: { seq: 5, type: "title", terminal: "t1", data: { title: "hello" } } },
      { jsonrpc: "2.0", method: "event", params: { seq: 6, type: "size", terminal: "t2", data: { cols: 90, rows: 30 } } },
      { jsonrpc: "2.0", method: "event", params: { seq: 7, type: "size", terminal: "t1", data: { cols: 60, rows: 25 } } },
    ]);
    await viewer.waitForSize({ cols: 60, rows: 25 }, 500, "target size update");
    expect(viewer.latestSize).toEqual({ cols: 60, rows: 25 });
    expect(viewer.getFatalError()).toBeNull();
    expect(() => { viewer.assertHealthy(); }).not.toThrow();
  } finally {
    viewer.close();
  }
});

it("目标终端的 size 事件缺 cols/rows 时，在 stdout data 回调里捕获 ZodError 并让用例直接失败（不外泄成未接住异常）", async () => {
  const { harness, viewer } = await createAttachedViewer("t1");
  try {
    harness.sendSubscriptionFrame(7, [
      { jsonrpc: "2.0", method: "event", params: { seq: 4, type: "size", terminal: "t1", data: {} } },
    ]);
    await expect(viewer.waitForSize({ cols: 60, rows: 25 }, 500, "malformed size")).rejects.toBeInstanceOf(ZodError);
    expect(() => { viewer.assertHealthy(); }).toThrow(ZodError);
  } finally {
    viewer.close();
  }
});

it("订阅通道收到非法 JSON 时捕获 SyntaxError 并让 assertHealthy 立刻抛错", async () => {
  const { harness, viewer } = await createAttachedViewer("t1");
  try {
    harness.stdout.write(encodeHerdrFrame(7, HERDR_FRAME_DATA, Buffer.from("{bad json\n", "utf8")));
    await expect(viewer.waitChecked(() => false, 500, "invalid json")).rejects.toBeInstanceOf(SyntaxError);
    expect(() => { viewer.assertHealthy(); }).toThrow(SyntaxError);
  } finally {
    viewer.close();
  }
});

it("协议错误或意外退出会拒绝待决 RPC 并记入 fatalError", async () => {
  const harness = new InMemoryViewerHarness();
  const viewer = new RealHcDesktopViewer("hc", {}, "t1", () => harness.process);
  try {
    harness.sendHello();
    const req1 = harness.waitForControlRequest(1);
    const attach = viewer.attachDesktop(80, 24);
    await req1;
    harness.sendControlError(1, -32000, "not_found");
    await expect(attach).rejects.toThrow("not_found");
  } finally {
    viewer.close();
  }

  const harness2 = new InMemoryViewerHarness();
  const viewer2 = new RealHcDesktopViewer("hc", {}, "t1", () => harness2.process);
  try {
    harness2.sendHello();
    const req2 = harness2.waitForControlRequest(1);
    const attach2 = viewer2.attachDesktop(80, 24);
    await req2;
    harness2.emitClose(1, null);
    await expect(attach2).rejects.toThrow("exited unexpectedly");
  } finally {
    viewer2.close();
  }
});

it("stdin EPIPE、进程 error 和协议帧超限都会记入 fatalError 并拒绝待决 RPC", async () => {
  const epipeHarness = new InMemoryViewerHarness();
  const epipeViewer = new RealHcDesktopViewer("hc", {}, "t1", () => epipeHarness.process);
  try {
    epipeHarness.sendHello();
    const req = epipeHarness.waitForControlRequest(1);
    const attach = epipeViewer.attachDesktop(80, 24);
    await req;
    epipeHarness.emitStdinError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await expect(attach).rejects.toThrow("EPIPE");
    expect(() => { epipeViewer.assertHealthy(); }).toThrow("EPIPE");
  } finally {
    epipeViewer.close();
  }

  const procErrHarness = new InMemoryViewerHarness();
  const procErrViewer = new RealHcDesktopViewer("hc", {}, "t1", () => procErrHarness.process);
  try {
    procErrHarness.sendHello();
    const req = procErrHarness.waitForControlRequest(1);
    const attach = procErrViewer.attachDesktop(80, 24);
    await req;
    procErrHarness.emitProcessError(new Error("spawn ENOENT"));
    await expect(attach).rejects.toThrow("spawn ENOENT");
    expect(() => { procErrViewer.assertHealthy(); }).toThrow("spawn ENOENT");
  } finally {
    procErrViewer.close();
  }

  const protoHarness = new InMemoryViewerHarness();
  const protoViewer = new RealHcDesktopViewer("hc", {}, "t1", () => protoHarness.process);
  try {
    protoHarness.sendHello();
    const req = protoHarness.waitForControlRequest(1);
    const attach = protoViewer.attachDesktop(80, 24);
    await req;
    const oversized = Buffer.alloc(9);
    oversized.writeUInt32LE(0, 0);
    oversized.writeUInt8(HERDR_FRAME_DATA, 4);
    oversized.writeUInt32LE(MAX_HERDR_FRAME_BYTES + 1, 5);
    protoHarness.stdout.write(oversized);
    await expect(attach).rejects.toThrow("real hc framed protocol error");
    expect(() => { protoViewer.assertHealthy(); }).toThrow("real hc framed protocol error");
  } finally {
    protoViewer.close();
  }
});

it("主动 close() 拒绝待决 RPC、后续 getSize() 直接拒绝，且之后的 close/stdin error 不判红", async () => {
  const harness = new InMemoryViewerHarness();
  const viewer = new RealHcDesktopViewer("hc", {}, "t1", () => harness.process);
  harness.sendHello();
  const req = harness.waitForControlRequest(1);
  const attach = viewer.attachDesktop(80, 24);
  await req;
  viewer.close();
  await expect(attach).rejects.toThrow("closed");
  await expect(viewer.getSize()).rejects.toThrow("closed");
  harness.emitStdinError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  harness.emitClose(0, "SIGTERM");
  expect(viewer.getFatalError()).toBeNull();
  expect(() => { viewer.assertHealthy(); }).not.toThrow();
});
