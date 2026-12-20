import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { ZodError } from "zod";
import { HERDR_FRAME_DATA, encodeHerdrFrame } from "./adapters/herdr-framed-protocol.ts";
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
      once: (event, listener) => {
        if (event === "error") this.emitter.once("error", listener);
        else this.emitter.once("close", listener);
      },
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
  harness.sendHello();
  const req1 = harness.waitForControlRequest(1);
  const attach = viewer.attachDesktop(80, 24);
  await req1;
  harness.sendControlError(1, -32000, "not_found");
  await expect(attach).rejects.toThrow("not_found");

  const harness2 = new InMemoryViewerHarness();
  const viewer2 = new RealHcDesktopViewer("hc", {}, "t1", () => harness2.process);
  harness2.sendHello();
  const req2 = harness2.waitForControlRequest(1);
  const attach2 = viewer2.attachDesktop(80, 24);
  await req2;
  harness2.emitClose(1, null);
  await expect(attach2).rejects.toThrow("exited unexpectedly");
  viewer.close();
  viewer2.close();
});
