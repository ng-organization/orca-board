// 验收：上下文用量为什么没有（不报 / 还没回复过 / 没查到加原因），以及型号没查到的原因。只看打开对话时的对外输出。
import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { createReasonHarness, type ReasonHarness } from "./conversation-unknown-reason-test-fixture.ts";
import { FakeHost } from "./session-locate-cache-host-test-fixture.ts";
import { createTempRoot } from "./session-locate-cache-test-fixture.ts";
import { AgyWorld, ClaudeWorld, NEVER_ALIVE_PID, agyTurn, claudeTurn } from "./session-locate-cache-world-test-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function open<W extends ClaudeWorld | AgyWorld>(build: (host: FakeHost, root: string) => W): { readonly world: W; readonly h: ReasonHarness } {
  const root = createTempRoot();
  const world = build(new FakeHost(), root);
  const h = createReasonHarness(world.harnessSpec());
  cleanups.push(() => { h.close(); rmSync(root, { recursive: true, force: true }); });
  return { world, h };
}
const claude = () => open((host, root) => new ClaudeWorld(host, root, { shell: process.ppid, claude: process.pid }));
const agy = () => open((host, root) => new AgyWorld(host, root, { wrapper: process.ppid, agy: process.pid, subagent: NEVER_ALIVE_PID }));

const OWNER_ONLY = `${JSON.stringify({ type: "user", timestamp: "2026-12-23T00:59:00.000Z", message: { content: "先看一下日志" } })}\n`;

function replyWithUsage(model: string): string {
  const usage = { input_tokens: 1_000, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 45_000, output_tokens: 300 };
  const message = { role: "assistant", type: "message", model, content: [{ type: "text", text: "看完了" }], usage };
  return `${OWNER_ONLY}${JSON.stringify({ type: "assistant", timestamp: "2026-12-23T00:59:10.000Z", message })}\n`;
}

it("[第 4 行] Claude 还没回复过（只有交办人的话）：no_reply_yet", async () => {
  const { world, h } = claude();
  world.useSession("sess-owner-only", OWNER_ONLY);
  expect((await h.read()).telemetry).toMatchObject({ contextUsage: null, contextUsageMissing: { status: "no_reply_yet" } });
});

it("[第 4 行] Claude 真没说过话（对话文件还没生成）：no_reply_yet", async () => {
  const { world, h } = claude();
  world.useSession("sess-fresh");
  expect((await h.read()).telemetry.contextUsageMissing).toEqual({ status: "no_reply_yet" });
});

it("[第 4 行] agy 没有用量：照旧算它不报 not_reported", async () => {
  const { world, h } = agy();
  world.openSession("conv-a", agyTurn("问题", "答复"));
  expect((await h.read()).telemetry).toMatchObject({ contextUsage: null, contextUsageMissing: { status: "not_reported" } });
});

it("[第 4 行] agy 没找到对话：上下文用量仍是 not_reported，不说成没查到", async () => {
  expect((await agy().h.read()).telemetry.contextUsageMissing).toEqual({ status: "not_reported" });
});

it("[第 4 行] Codex：照旧算它不报 not_reported", async () => {
  const { h } = claude();
  Object.assign(h.terminal, { provider: "codex", argv: ["codex"] });
  expect((await h.read()).telemetry.contextUsageMissing).toEqual({ status: "not_reported" });
});

it("[第 4 行] Claude 没找到对话：unknown，原因跟对话的一样", async () => {
  expect((await claude().h.read()).telemetry.contextUsageMissing).toEqual({ status: "unknown", reason: "registration_not_found" });
});

it("[第 4 行] Claude 终端已退出又没存过对话：unknown + agent_exited", async () => {
  const { h } = claude();
  h.terminal.finished = true;
  expect((await h.read()).telemetry.contextUsageMissing).toEqual({ status: "unknown", reason: "agent_exited" });
});

it("[第 4 行] 有用量、不知道这个型号的上限：unknown + context_limit_unknown，不猜上限", async () => {
  const { world, h } = claude();
  world.useSession("sess-mystery", replyWithUsage("mystery-model-x"));
  expect((await h.read()).telemetry).toMatchObject({ contextUsage: null, contextUsageMissing: { status: "unknown", reason: "context_limit_unknown" } });
});

it("[照旧] 不知道这个型号的上限时不猜：用量是空的，型号照样显示", async () => {
  const { world, h } = claude();
  world.useSession("sess-mystery", replyWithUsage("mystery-model-x"));
  expect((await h.read()).telemetry).toMatchObject({ contextUsage: null, modelId: "mystery-model-x" });
});

it("[第 4 行] 有回复、没读到用量：unknown + usage_record_not_found", async () => {
  const { world, h } = claude();
  world.useSession("sess-no-usage", claudeTurn("问题", "答复"));
  expect((await h.read()).telemetry.contextUsageMissing).toEqual({ status: "unknown", reason: "usage_record_not_found" });
});

it("[照旧] 有用量时照样给数字，不带「为什么没有」", async () => {
  const { world, h } = claude();
  world.useSession("sess-usage", replyWithUsage("claude-opus-5-5"));
  const { telemetry } = await h.read();
  expect(telemetry.contextUsage).toMatchObject({ usedTokens: 50_000 });
  expect(telemetry.contextUsageMissing).toBeUndefined();
});

it("[第 5 行] Claude 没找到对话、哪里都没写型号：带 modelUnknownReason", async () => {
  expect((await claude().h.read()).telemetry).toMatchObject({ modelId: null, modelUnknownReason: "registration_not_found" });
});

it("[第 5 行] agy 没找到对话、哪里都没写型号：带 modelUnknownReason", async () => {
  expect((await agy().h.read()).telemetry).toMatchObject({ modelId: null, modelUnknownReason: "session_lock_not_found" });
});

it("[照旧][第 5 行] 没找到对话、但终端标签里有型号：显示型号，不带原因", async () => {
  const { h } = claude();
  h.terminal.labels = { "orca.model": "claude-opus-5-5" };
  const { telemetry } = await h.read();
  expect(telemetry.modelId).toBe("claude-opus-5-5");
  expect(telemetry.modelUnknownReason).toBeUndefined();
});

it("[照旧][第 5 行] 没找到对话、但启动命令里有型号：显示型号，不带原因", async () => {
  const { h } = agy();
  h.terminal.argv = ["agy", "--model", "claude-sonnet-5-5-high"];
  const { telemetry } = await h.read();
  expect(telemetry.modelId).not.toBeNull();
  expect(telemetry.modelUnknownReason).toBeUndefined();
});

it("[照旧][第 5 行] 找到了对话、只是 AI 没报型号：型号是空的，不带原因", async () => {
  const { world, h } = agy();
  world.openSession("conv-no-model", agyTurn("问题", "答复"));
  const { telemetry } = await h.read();
  expect(telemetry.modelId).toBeNull();
  expect(telemetry.modelUnknownReason).toBeUndefined();
});

it("[照旧][第 5 行] 真没说过话：型号是空的，不带原因", async () => {
  const { world, h } = claude();
  world.useSession("sess-fresh");
  const { telemetry } = await h.read();
  expect(telemetry.modelId).toBeNull();
  expect(telemetry.modelUnknownReason).toBeUndefined();
});
