import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  HERDR_FRAME_DATA,
  HerdrFramedParser,
  encodeHerdrFrame,
  type HerdrDecodedFrame,
} from "./adapters/herdr-framed-protocol.ts";
import { withTreeBoard, type TreeTerminal } from "./board-terminal-tree-test-fixture.ts";
import { waitUntil } from "./terminal-screen-stream-test-fixture.ts";

const CALL_TIMEOUT_MS = 2_000;

const TERMINALS: readonly TreeTerminal[] = [
  { address: "t1", name: "lead-claude", kind: "claude", project: "alpha-repo", parent: null, labels: { role: "planner" } },
  { address: "t2", name: "child-agy", kind: "agy", project: "alpha-repo", parent: "t1" },
];

const RawRpcObjectSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  id: z.number().int().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() }).optional(),
});
type RawRpcObject = z.infer<typeof RawRpcObjectSchema>;

const HelloResultSchema = z.object({ framed: z.boolean() });
const SubscribeResultSchema = z.object({ channel: z.number().int().positive() });
const EventParamsSchema = z.object({
  seq: z.number().int().positive(),
  type: z.string(),
  terminal: z.string(),
  data: z.unknown(),
});

interface ReceivedEventFrame {
  readonly channel: number;
  readonly kind: number;
  readonly rawText: string;
  readonly message: RawRpcObject;
}

class FramedFakeHcProbe {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly parser: HerdrFramedParser;
  private readonly replies = new Map<number, RawRpcObject>();
  private readonly events: ReceivedEventFrame[] = [];
  private readonly listeners = new Set<() => void>();
  private helloLine: string | null = null;
  private protocolError: string | null = null;
  private nextId = 1;

  constructor(bin: string) {
    this.child = spawn(bin, ["connect"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env["PATH"], HC_SESSION: "isolated-board-terminal-tree-framed-581" },
    });
    this.parser = new HerdrFramedParser({
      onHelloLine: (line) => {
        this.helloLine = line;
        this.notify();
      },
      onFrame: (frame) => { this.onFrame(frame); },
      onProtocolError: (reason) => {
        this.protocolError = reason;
        this.notify();
      },
    });
    this.child.stdout.on("data", (chunk: Buffer) => { this.parser.push(chunk); });
    this.child.stderr.resume();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async handshakeFramed(): Promise<boolean> {
    const line = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { framed: true } });
    this.child.stdin.write(`${line}\n`);
    await waitUntil(this, () => this.helloLine !== null, CALL_TIMEOUT_MS, "hello response", () => this.protocolError);
    const msg = parseJson(this.helloLine ?? "", RawRpcObjectSchema);
    return HelloResultSchema.parse(msg.result).framed;
  }

  async call(method: string, params: Readonly<Record<string, unknown>>): Promise<RawRpcObject> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }), "utf8");
    this.child.stdin.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, payload));
    await waitUntil(this, () => this.replies.has(id), CALL_TIMEOUT_MS, `framed reply to ${method}`, () => this.protocolError);
    const msg = this.replies.get(id);
    this.replies.delete(id);
    if (msg === undefined) throw new Error(`missing framed reply to ${method}`);
    return msg;
  }

  async waitForEvent(): Promise<ReceivedEventFrame> {
    await waitUntil(this, () => this.events.length > 0, CALL_TIMEOUT_MS, "SIGUSR1 pushed event frame", () => this.protocolError);
    const first = this.events[0];
    if (first === undefined) throw new Error("missing event frame after wait");
    return first;
  }

  receivedEvents(): readonly ReceivedEventFrame[] {
    return [...this.events];
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill("SIGTERM");
  }

  private onFrame(frame: HerdrDecodedFrame): void {
    const rawText = frame.payload.toString("utf8");
    if (frame.channel === 0 && frame.kind === HERDR_FRAME_DATA) {
      const msg = parseJson(rawText, RawRpcObjectSchema);
      if (msg.method === "event") {
        this.events.push({ channel: frame.channel, kind: frame.kind, rawText, message: msg });
        this.notify();
        return;
      }
      if (msg.id !== undefined) {
        this.replies.set(msg.id, msg);
        this.notify();
      }
      return;
    }
    for (const line of rawText.split("\n")) {
      if (line.trim().length === 0) continue;
      const msg = parseJson(line, RawRpcObjectSchema);
      this.events.push({ channel: frame.channel, kind: frame.kind, rawText, message: msg });
    }
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

function listChildCommands(): ReadonlyMap<number, string> {
  const out = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf8" });
  const children = new Map<number, string>();
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) continue;
    if (Number(match[2]) === process.pid) children.set(Number(match[1]), match[3].trim());
  }
  return children;
}

function fakeCoreBinsSpawnedSince(before: ReadonlyMap<number, string>): readonly string[] {
  const bins = new Set<string>();
  for (const [pid, args] of listChildCommands()) {
    if (before.has(pid)) continue;
    const parts = args.split(/\s+/u);
    if (parts.length >= 2 && parts.at(-1) === "connect") {
      const bin = parts.at(-2);
      if (bin !== undefined) bins.add(bin);
    }
  }
  return [...bins];
}

it("#581 framed 模式下 SIGUSR1 推的事件作为 DATA 帧发到 events.subscribe 返回的 channel，未知方法立刻回 -32601", async () => {
  const before = listChildCommands();
  await withTreeBoard(TERMINALS, "lead-claude", async ({ pushEvents }) => {
    const bins = fakeCoreBinsSpawnedSince(before);
    expect(bins).toHaveLength(1);
    const probe = new FramedFakeHcProbe(bins[0] ?? "");
    try {
      expect(await probe.handshakeFramed()).toBe(true);
      const subReply = await probe.call("events.subscribe", {});
      const channel = SubscribeResultSchema.parse(subReply.result).channel;
      const unknownReply = await probe.call("unknown.method", {});
      expect(unknownReply.error?.code).toBe(-32601);

      pushEvents([{ type: "labels", terminal: "t1", data: { labels: { role: "reviewer" } } }]);
      const evFrame = await probe.waitForEvent();
      expect(evFrame.channel, "事件必须发到 events.subscribe 返回的 channel，而不是 channel 0").toBe(channel);
      expect(evFrame.kind, "事件帧必须是 DATA 帧 (kind 0)").toBe(HERDR_FRAME_DATA);
      expect(evFrame.rawText.endsWith("\n"), "事件载荷行尾必须带换行符").toBe(true);
      expect(evFrame.message.method).toBe("event");
      expect(EventParamsSchema.parse(evFrame.message.params)).toMatchObject({
        type: "labels",
        terminal: "t1",
        data: { labels: { role: "reviewer" } },
      });
      expect(probe.receivedEvents().filter((ev) => ev.channel === 0)).toHaveLength(0);
    } finally {
      probe.close();
    }
  });
});
