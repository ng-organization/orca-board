// 跟读的两条规矩：
// 1. 页面写着「查不到」或「可能不是最新的」时，不管后来找到的是哪段会话，都推一次重取，而且只推一次；
// 2. 手上已有会话、只是页面还等着更正时，隔一阵才重找一次；AI 状态一变照样马上找。
import { GetConversationOutputSchema, parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { LocalProcessProbe } from "../adapters/process-tree.ts";
import { FlakyHost } from "../testing/conversation-flaky-host-test-fixture.ts";
import { createCacheHarness, createTempRoot, type CacheHarness } from "../testing/session-locate-cache-test-fixture.ts";
import { ClaudeWorld, claudeTurn } from "../testing/session-locate-cache-world-test-fixture.ts";

const RELOOK_GAP_MS = 3_000;
/** 跟读每轮隔 300 毫秒，到点后最多再等一轮。 */
const ONE_POLL_MS = 300;
const OLD = "sess-old";
const NEW = "sess-new";
/** 对话文件刚建好、还没有问答时只有这类元信息行。 */
const META_ONLY = `${JSON.stringify({ type: "mode", mode: "normal", sessionId: NEW })}\n`;

/** 记下每次列进程的时刻：列进程失败的也算。 */
class RecordingHost extends FlakyHost {
  readonly lookedAt: number[] = [];
  override createProbe(): LocalProcessProbe {
    const probe = super.createProbe();
    return { ...probe, listProcesses: (target) => { this.lookedAt.push(Date.now()); return probe.listProcesses(target); } };
  }
}

const opened: CacheHarness[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.close();
  vi.useRealTimers();
});

function setUp() {
  const host = new RecordingHost();
  const world = new ClaudeWorld(host, createTempRoot(), { shell: process.ppid, claude: process.pid });
  const h = createCacheHarness(world.harnessSpec());
  opened.push(h);
  return { host, world, h };
}
const resets = (h: CacheHarness): number => h.streamFrames().filter((frame) => frame.kind === "conversation_reset").length;
async function readPage(h: CacheHarness) {
  const { text } = await h.getConversation();
  return { text, page: GetConversationOutputSchema.parse(parseJson(text, z.unknown())) };
}

/** 对话开着、跟读认得这段会话，然后本机进程读不到，页面顶着旧对话。 */
async function openThenLoseProcesses() {
  const env = setUp();
  env.world.useSession(OLD, claudeTurn("进度怎么样", "看完日志"));
  await env.h.open();
  await env.h.advance(5_000);
  env.host.removeFile(env.world.sessionFilePath());
  env.host.broken = true;
  expect((await readPage(env.h)).page).toMatchObject({ mode: "conversation", possiblyOutdated: { reason: "local_probe_failed" } });
  env.host.lookedAt.length = 0;
  return env;
}

it("查不到登记，后来登记有了、对话文件里还没有问答：推一次重取，页面不再写查不到", async () => {
  const { world, h } = setUp();
  await h.open();
  expect((await readPage(h)).page).toMatchObject({ emptyReason: "session_not_found", unknownReason: "registration_not_found" });
  await h.advance(2_000);
  world.useSession(NEW, META_ONLY);
  await h.advance(5_000);
  expect(resets(h)).toBe(1);
  expect((await readPage(h)).text).not.toContain("not_found");
  await h.advance(10_000);
  expect(resets(h)).toBe(1);
});

it("先查不到登记，再读进程失败、顶着旧对话，最后换成新会话：推一次重取，「可能不是最新的」不再带", async () => {
  const { host, world, h } = setUp();
  world.useSession(OLD, claudeTurn("进度怎么样", "看完日志"));
  await h.getConversation();
  host.removeFile(world.sessionFilePath());
  await h.open();
  await h.advance(2_000);
  host.broken = true;
  expect((await readPage(h)).page).toMatchObject({ mode: "conversation", possiblyOutdated: { reason: "local_probe_failed" } });
  await h.advance(2_000);
  host.broken = false;
  world.useSession(NEW, claudeTurn("换一件事", "新的一段"));
  await h.advance(5_000);
  expect(resets(h)).toBe(1);
  const after = await readPage(h);
  expect(after.text).toContain("新的一段");
  expect(after.page).not.toHaveProperty("possiblyOutdated");
  await h.advance(10_000);
  expect(resets(h)).toBe(1);
});

it("查不到登记，后来有了一段带问答的新会话：先推新内容，再推一次重取", async () => {
  const { world, h } = setUp();
  await h.open();
  await h.advance(2_000);
  const seen = h.streamFrames().length;
  world.useSession(NEW, claudeTurn("换一件事", "新的一段"));
  await h.advance(5_000);
  const kinds = h.streamFrames().slice(seen).map((frame) => frame.kind);
  expect(kinds).toContain("conversation_blocks_appended");
  expect(kinds.filter((kind) => kind === "conversation_reset")).toHaveLength(1);
  expect(kinds.indexOf("conversation_reset")).toBeGreaterThan(kinds.indexOf("conversation_blocks_appended"));
});

it("顶着旧对话、一直读不到进程：3 秒内只找一次，过了 3 秒再找；好了以后页面照样变回来", async () => {
  const { host, world, h } = await openThenLoseProcesses();
  await h.advance(20_000);
  const rounds = [...new Set(host.lookedAt)];
  const gaps = rounds.slice(1).map((at, i) => at - (rounds[i] ?? 0));
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(RELOOK_GAP_MS);
  expect(Math.max(...gaps)).toBeLessThanOrEqual(RELOOK_GAP_MS + ONE_POLL_MS);
  expect(resets(h)).toBe(0);
  host.broken = false;
  world.useSession(OLD);
  await h.advance(RELOOK_GAP_MS + 2 * ONE_POLL_MS);
  expect(resets(h)).toBe(1);
  expect((await readPage(h)).page).not.toHaveProperty("possiblyOutdated");
});

it("顶着旧对话时 AI 状态变了：不等 3 秒，马上重找", async () => {
  const { host, world, h } = await openThenLoseProcesses();
  await h.advance(ONE_POLL_MS + 100);
  expect(new Set(host.lookedAt).size).toBe(1);
  host.broken = false;
  world.useSession(OLD);
  h.setStatus("working");
  await h.advance(2 * ONE_POLL_MS);
  expect(resets(h)).toBe(1);
});
