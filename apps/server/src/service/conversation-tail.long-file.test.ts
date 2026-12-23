// 对话文件大到一次读不完时，从「查不到」变成找到：页面最后要一条不乱、一条不缺，重取只推一次。
// 推送按到达的先后喂给一张假页面：追加的按编号合并到末尾，收到重取就真去读一页；合并规则跟看板页面一样（应用之间不许互相引用，这里照写一份）。
import { rmSync } from "node:fs";
import {
  AgentIdSchema, ConversationSessionIdSchema, GetConversationOutputSchema, MachineCodeSchema, RemoteRepoProjectIdSchema, TerminalIdSchema, parseJson,
  type ConversationEvent,
} from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createClaudeConversationReader } from "../adapters/claude-reader.ts";
import type { SessionLocateResult } from "../adapters/conversation-types.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { FlakyHost } from "../testing/conversation-flaky-host-test-fixture.ts";
import { createCacheHarness, createTempRoot, type CacheHarness, type StreamFrame } from "../testing/session-locate-cache-test-fixture.ts";
import { ClaudeWorld, claudeTurn } from "../testing/session-locate-cache-world-test-fixture.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import { ConversationOutputStore } from "./conversation-output-store.ts";
import { ActiveConversationTail } from "./conversation-tail.ts";
import { DeliveryMatcher } from "./delivery-matcher.ts";

/** 60 轮、每轮约 80 KB，一共约 4.8 MB：要分三次才读得完，条数也超过一页的 50 条。 */
const ROUNDS = 60;
const FILLER = "x".repeat(80_000);
const LONG = "sess-long";
const POLL_MS = 300;

const longTranscript = (tag: string): string => [...new Array(ROUNDS).keys()].map((i) => claudeTurn(`${tag}问${String(i)}`, `${tag}答${String(i)} ${FILLER}`)).join("");
const longOrder = (tag: string): readonly string[] => [...new Array(ROUNDS).keys()].map((i) => [`${tag}问${String(i)}`, `${tag}答${String(i)}`]).flat();

const BlockSchema = z.looseObject({ id: z.string(), kind: z.string(), text: z.string().optional() });
type PageBlock = z.infer<typeof BlockSchema>;
const FrameBlocksSchema = z.looseObject({ blocks: z.array(BlockSchema) });

/** 能在读第几段时失败一次的读取器。 */
class ChunkHost extends FlakyHost {
  failReadAtOffsetOver: number | null = null;
  override createFileReader(): FileSliceReaderPort {
    const reader = super.createFileReader();
    return {
      ...reader,
      readRange: (path, offsetBytes, maxBytes) => {
        if (this.failReadAtOffsetOver !== null && offsetBytes > this.failReadAtOffsetOver) {
          this.failReadAtOffsetOver = null;
          return Promise.reject(new Error("read failed once"));
        }
        return reader.readRange(path, offsetBytes, maxBytes);
      },
    };
  }
}

const opened: CacheHarness[] = [];
const tempRoots: string[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.close();
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

class FakePage {
  private blocks: PageBlock[] = [];
  private seen: number;
  readonly resets: StreamFrame[] = [];
  private readonly h: CacheHarness;
  constructor(h: CacheHarness) { this.h = h; this.seen = h.streamFrames().length; }

  private append(incoming: readonly PageBlock[]): void {
    for (const block of incoming) {
      const at = this.blocks.findIndex((b) => b.id === block.id);
      if (at >= 0) this.blocks[at] = block;
      else this.blocks.push(block);
    }
  }

  private async reload(): Promise<void> {
    const page = GetConversationOutputSchema.parse(parseJson((await this.h.getConversation()).text, z.unknown()));
    const incoming = page.mode === "conversation" ? z.array(BlockSchema).parse(page.blocks) : [];
    const anchor = this.blocks.findIndex((b) => b.id === incoming[0]?.id);
    this.blocks = anchor >= 0 ? [...this.blocks.slice(0, anchor), ...incoming] : [...incoming];
  }

  /** 过一段时间，边走边把新到的推送喂给页面。 */
  async run(ms: number): Promise<void> {
    for (let used = 0; used < ms; used += POLL_MS) {
      await this.h.advance(POLL_MS);
      const frames = this.h.streamFrames();
      const fresh = frames.slice(this.seen);
      this.seen = frames.length;
      for (const frame of fresh) {
        if (frame.kind === "conversation_blocks_appended") this.append(FrameBlocksSchema.parse(frame).blocks);
        if (frame.kind === "conversation_reset") { this.resets.push(frame); await this.reload(); }
      }
    }
  }

  /** 页面从上到下写着的话，只留开头的编号。 */
  order(): readonly string[] { return this.blocks.filter((b) => b.text !== undefined).map((b) => b.text?.split(" ")[0] ?? ""); }
}

/** 页面开着、写着「查不到」。 */
async function openNotFound() {
  const host = new ChunkHost();
  const world = new ClaudeWorld(host, createTempRoot(), { shell: process.ppid, claude: process.pid });
  const h = createCacheHarness(world.harnessSpec());
  opened.push(h);
  expect((await h.open()).text).toContain("registration_not_found");
  await h.advance(1_000);
  return { host, world, h, page: new FakePage(h) };
}

it("超过 2 MiB 的新会话找到以后：页面顺序不乱、不缺，重取只推一次", async () => {
  const { world, page } = await openNotFound();
  world.useSession(LONG, longTranscript("长"));
  await page.run(6_000);
  expect(page.order()).toEqual(longOrder("长"));
  expect(page.resets.map((r) => r["reason"])).toEqual(["resync"]);
});

it("读到一半有一次读失败：下一轮接着读，页面照样完整，重取只推一次", async () => {
  const { host, world, page } = await openNotFound();
  host.failReadAtOffsetOver = 1024 * 1024;
  world.useSession(LONG, longTranscript("长"));
  await page.run(6_000);
  expect(host.failReadAtOffsetOver).toBeNull();
  expect(page.order()).toEqual(longOrder("长"));
  expect(page.resets).toHaveLength(1);
});

it("读到一半换了会话：欠着的重取推给新会话，不推给旧的，页面最后是新会话的内容", async () => {
  const { world, h, page } = await openNotFound();
  world.useSession(LONG, longTranscript("长"));
  await page.run(POLL_MS);
  expect(page.order().length).toBeGreaterThan(0);
  expect(page.resets).toHaveLength(0);
  world.useSession("sess-next", longTranscript("新"));
  h.setStatus("working");
  await page.run(6_000);
  expect(page.resets.map((r) => r.sessionId)).toEqual(["sess-next"]);
  expect(page.order().slice(-longOrder("新").length)).toEqual(longOrder("新"));
});

it("读到一半文件被截断重写：页面最后是重写后的内容，截断那次重取以外不再多推", async () => {
  const { host, world, page } = await openNotFound();
  world.useSession(LONG, longTranscript("长"));
  await page.run(POLL_MS);
  expect(page.order().length).toBeGreaterThan(0);
  expect(page.resets).toHaveLength(0);
  host.writeFile(world.transcriptPath(LONG), claudeTurn("重写问", "重写答"));
  await page.run(6_000);
  expect(page.order()).toEqual(["重写问", "重写答"]);
  expect(page.resets.map((r) => r["reason"])).toEqual(["file_rotated"]);
});

/** 远端空闲的 AI：没有事情发生时，跟读每次只跑一轮就停。 */
function idleRemoteRuntime(): AgentRuntimeTarget {
  const id = AgentIdSchema.parse("m2:t1");
  const projectId = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
  const machineCode = MachineCodeSchema.parse("m2");
  return {
    summary: {
      id, terminalId: TerminalIdSchema.parse(id), machineCode, machineLabel: "far", projectId, name: "worker", parentTerminalId: null, roleLabel: null, groupLabel: null,
      provider: "claude_code", status: "idle", waitingKind: null, statusSince: "2026-12-23T01:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: projectId, machineCode: null, name: "demo" },
    terminal: {
      address: "t1", name: "worker", parent: null, labels: {}, argv: ["claude"], state: "live", cwd: "/w", created_ms: 1_766_000_000_000, title: "", turn: 1, reported: true, pid: 1,
      status: { state: "idle" }, foreground: { name: "claude", pid: 2, argv: ["claude"], cwd: "/w" },
    },
    hcAddress: "t1", machineInfo: { machineCode, hcMachineName: "far", machineConnected: true },
  };
}

it("远端空闲的 AI：长文件没读完就接着读，读到末尾推一次重取，然后照旧停下", async () => {
  const host = new ChunkHost();
  const root = createTempRoot();
  tempRoots.push(root);
  const world = new ClaudeWorld(host, root, { shell: process.ppid, claude: process.pid });
  let located: SessionLocateResult = { kind: "empty" };
  const runtime = idleRemoteRuntime();
  const tail = new ActiveConversationTail({
    agentId: runtime.summary.id, logger: createNoopLogger(), outputStore: new ConversationOutputStore(), deliveryMatcher: new DeliveryMatcher(), now: () => new Date(),
    getRuntime: () => runtime, locateSession: () => Promise.resolve(located), getFileReader: () => host.createFileReader(),
    getProviderReader: () => createClaudeConversationReader(), persistSession: vi.fn(), snapshotKnownSessionIds: () => [], onConversationSeqAdvanced: vi.fn(), onEmpty: vi.fn(),
  });
  const events: ConversationEvent[] = [];
  const stop = new AbortController();
  const pump = (async () => { for await (const ev of tail.subscribe(undefined, stop.signal)) events.push(ev); })();
  await vi.advanceTimersByTimeAsync(5_000);
  world.useSession(LONG, longTranscript("长"));
  const filePath = world.transcriptPath(LONG);
  located = { kind: "located", session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse(LONG), filePath, fullFilePath: null, fileExists: true } };
  tail.nudge(true);
  await vi.advanceTimersByTimeAsync(10_000);
  const kinds = events.map((ev) => ev.kind);
  expect(kinds.filter((kind) => kind === "conversation_reset")).toHaveLength(1);
  expect(kinds.lastIndexOf("conversation_blocks_appended")).toBeLessThan(kinds.indexOf("conversation_reset"));
  expect(events.flatMap((ev) => (ev.kind === "conversation_blocks_appended" ? ev.blocks : []))).toHaveLength(2 * ROUNDS);
  expect(vi.getTimerCount()).toBe(0);
  stop.abort();
  await pump;
  tail.dispose();
});
