// 对话页头遥测（模型、思考强度、上下文用量）的接口测试。只看外面看得到的：真后台 + 假 herdr-core，只经 HTTP。
// - 派角色：POST /work-groups/{groupId}/spawn 起的终端带不带 orca.effort 标签与 --effort 参数。
// - GET /agents/{agentId}/conversation 的 telemetry，以及对话记录追加后事件流 conversation_telemetry_updated 与 GET 的更新。
// - 每块假屏幕都写着「ctx 87% (174k/200k)」：接口里不许出现这组数（不拿终端屏幕猜用量）。
// 模型元数据、70% / 90% 分档、缺字段时怎么加的全部分支在内存单测里。
// 夹具见 conversation-header-test-fixture.ts、agy-transcript-test-fixture.ts 与 testing/work-groups-855-test-fixture.ts。
import { ConversationEventSchema, GetConversationOutputSchema, type ConversationTelemetry } from "@orca-board/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agyLongTailAfter, agyPlanner, agyRounds } from "./agy-transcript-test-fixture.ts";
import {
  apiGet, appendRecord, cleanupTelemetry, compactLine, openConversationFeed, ownerLine, replyLine, startTelemetryServer, syntheticLine,
  type EventFeed, type FakeTerminal, type JsonRecord, type TelemetryServer,
} from "./conversation-header-test-fixture.ts";
import { runCleanups, startGroup } from "./testing/work-groups-805-test-fixture.ts";
import { REMOTE, bootSpawn, createSpawnHarness, spawn, spawnOk, startedRun, workerBody } from "./testing/work-groups-855-test-fixture.ts";

/** 命令参数里每个 --effort 后面跟的值（--effort=x 也算），看有没有、有几个。 */
function effortArgs(argv: readonly string[]): readonly string[] {
  return argv.flatMap((arg, i) => {
    if (arg === "--effort") return [argv[i + 1] ?? "<missing>"];
    return arg.startsWith("--effort=") ? [arg.slice("--effort=".length)] : [];
  });
}

describe("派角色时记录思考强度", () => {
  afterEach(runCleanups);

  const CLAUDE_CODE_REVIEWER = '[roles.reviewer]\nai_program = "claude_code"\nmodel = "claude-opus-5-5"\n';

  /** 派一个 agy 工人（gemini-helium-high）和一个 claude_code 审查（claude-opus-5-5），返回两次 terminal.run 的参数。 */
  async function spawnWorkerAndReviewer(roles: string) {
    const h = await createSpawnHarness();
    const { server } = await bootSpawn(h, { roles });
    const { groupId } = await startGroup(server);
    spawnOk(await spawn(server, groupId, workerBody()), "spawn agy worker");
    spawnOk(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv-855", ticket: 855 }), "spawn claude_code reviewer");
    return { worker: startedRun(h, 0).params, reviewer: startedRun(h, 1).params };
  }

  it("角色配了 effort：模型名自带档位的 agy 标签写模型后缀 high、命令不带 --effort；claude_code 标签取配置值、命令带且只带一次 --effort", async () => {
    const { worker, reviewer } = await spawnWorkerAndReviewer(`[roles.worker]\neffort = "xhigh"\n\n${CLAUDE_CODE_REVIEWER}effort = "max"\n`);
    expect(worker.labels?.["orca.effort"]).toBe("high");
    expect(reviewer.labels?.["orca.effort"]).toBe("max");
    expect(effortArgs(worker.argv), JSON.stringify(worker.argv)).toEqual([]);
    expect(effortArgs(reviewer.argv), JSON.stringify(reviewer.argv)).toEqual(["max"]);
  });

  it("角色没配 effort：标签取模型后缀 high；模型不带后缀时不写 orca.effort", async () => {
    const { worker, reviewer } = await spawnWorkerAndReviewer(CLAUDE_CODE_REVIEWER);
    expect(worker.labels?.["orca.effort"]).toBe("high");
    expect(reviewer.labels ?? {}).not.toHaveProperty("orca.effort");
  });
});

// ───────── 对话遥测：整份共用一个后台 ─────────
const SONNET = "claude-sonnet-5-5-high";
const OPUS = "claude-opus-5-5-high";
const NEON = "gemini-4-neon-high";
const managed = (model: string, effort?: string): Readonly<Record<string, string>> => ({
  "orca.managed": "1", "orca.model": model, ...(effort !== undefined ? { "orca.effort": effort } : {}),
});

const CLAUDE_TERMINALS: readonly FakeTerminal[] = [
  {
    address: "claude-manual", app: "claude-code", argv: ["claude"],
    records: [
      ownerLine(1, "please look at the failing build"),
      replyLine(2, "claude-sonnet-5-5", { input: 1_000, cacheCreation: 9_000, cacheRead: 40_000 }, "low"),
      ownerLine(3, "now fix it"),
      replyLine(4, "claude-opus-5-5", { input: 1_200, cacheCreation: 35_800, cacheRead: 200_000 }, "xhigh"),
      syntheticLine(5),
    ],
  },
  {
    address: "claude-no-effort", app: "claude-code", argv: ["claude"],
    records: [ownerLine(1, "summarise the log"), replyLine(2, "claude-sonnet-5-5", { input: 5_000, cacheCreation: 15_000, cacheRead: 80_000 })],
  },
  {
    address: "claude-managed", app: "claude-code", argv: ["claude", "--model", "claude-opus-5-5"], labels: managed("claude-opus-5-5", "max"),
    records: [ownerLine(1, "review the diff"), replyLine(2, "claude-sonnet-5-5", { input: 20_000, cacheCreation: 80_000, cacheRead: 200_000 }, "low")],
  },
  {
    address: "claude-live", app: "claude-code", argv: ["claude"],
    records: [ownerLine(1, "keep going"), replyLine(2, "claude-opus-5-5", { input: 2_000, cacheCreation: 35_000, cacheRead: 200_000 }, "high")],
  },
];

const AGY_TERMINALS: readonly FakeTerminal[] = [
  {
    address: "agy-managed", app: "agy", argv: ["agy"], labels: managed(SONNET),
    records: agyRounds(SONNET, [{ input: 16_815, cacheRead: 0, output: 637 }, { input: 2_896, cacheRead: 170_800, output: 347 }], { input: 5_388, cacheRead: 444_612, output: 560 }),
  },
  {
    address: "agy-manual", app: "agy", argv: ["agy", "--model", OPUS, "--effort", "low"],
    records: agyRounds(OPUS, [{ input: 20_000, cacheRead: 300_000, output: 400 }], { input: 2_684, cacheRead: 747_316, output: 594 }),
  },
  {
    address: "agy-unknown-window", app: "agy", argv: ["agy"], labels: managed(NEON, "max"),
    records: agyRounds(NEON, [], { input: 5_000, cacheRead: 169_000, output: 200 }),
  },
  {
    address: "agy-no-model", app: "agy", argv: ["agy"],
    records: [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>how much context is left?</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "Status line says ctx 63% (126k/200k) used." },
    ],
  },
  {
    address: "agy-long-tail", app: "agy", argv: ["agy"], labels: managed(OPUS),
    records: agyLongTailAfter(agyRounds(OPUS, [{ input: 4_000, cacheRead: 100_000, output: 300 }], { input: 12_000, cacheRead: 608_000, output: 450 }), 90),
  },
  {
    address: "agy-live", app: "agy", argv: ["agy"], labels: managed(SONNET),
    records: agyRounds(SONNET, [], { input: 1_500, cacheRead: 98_500, output: 120 }),
  },
];

let telemetryServer: TelemetryServer | null = null;

function started(): TelemetryServer {
  if (telemetryServer === null) throw new Error("telemetry server was not started");
  return telemetryServer;
}

beforeAll(async () => {
  telemetryServer = await startTelemetryServer({ terminals: [...CLAUDE_TERMINALS, ...AGY_TERMINALS] });
});

afterAll(cleanupTelemetry);

/** GET 对话：200、过契约、不含假屏幕上的用量；返回 telemetry。 */
async function telemetryOf(address: string): Promise<ConversationTelemetry | undefined> {
  const reply = await apiGet(started().server, `/agents/${encodeURIComponent(`m1:${address}`)}/conversation`);
  expect(reply.status, reply.text.slice(0, 400)).toBe(200);
  expect(reply.text, "接口里不许出现假屏幕上的 174k / 87%").not.toMatch(/174000|174k|87%/u);
  return GetConversationOutputSchema.parse(reply.body).telemetry;
}

/** 期望的 contextUsage：已用、1M 上限、按满额窗口算的百分比。 */
const usageOf = (usedTokens: number, usedPct: number): JsonRecord => ({ usedTokens, maxTokens: 1_000_000, usedPct: expect.closeTo(usedPct, 6) });
const OPUS_NAMES = { modelId: "claude-opus-5-5", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5" };

it.each([
  { address: "claude-manual", how: "手动起的取最新一条真回复（跳过 <synthetic>）的模型、强度与三项输入之和", expected: { ...OPUS_NAMES, effort: "xhigh", contextUsage: usageOf(237_000, 23.7) } },
  { address: "claude-no-effort", how: "记录里没报强度就是 null，不猜", expected: { modelId: "claude-sonnet-5-5", effort: null, contextUsage: usageOf(100_000, 10) } },
  { address: "claude-managed", how: "编排起的模型与强度以标签为准，用量仍取对话记录", expected: { ...OPUS_NAMES, effort: "max", contextUsage: usageOf(300_000, 30) } },
])("Claude Code：$how", async ({ address, expected }) => {
  expect(await telemetryOf(address)).toMatchObject(expected);
});

it.each([
  { address: "agy-managed", how: "编排起的按标签认模型、强度取后缀，用量取三轮里最新一轮", expected: { modelId: SONNET, effort: "high", contextUsage: usageOf(450_000, 45) } },
  { address: "agy-manual", how: "手动起的按命令参数认，--effort 优先于模型后缀", expected: { modelId: OPUS, effort: "low", contextUsage: usageOf(750_000, 75) } },
  {
    address: "agy-unknown-window", how: "标签 orca.effort 优先于模型后缀；窗口未知的模型有用量也回 null，不猜窗口",
    expected: { modelId: NEON, modelShortName: "Neon", modelFullName: "Gemini 4 Neon", effort: "max", contextUsage: null },
  },
  {
    address: "agy-no-model", how: "没有模型也没有用量统计时全为 null，屏幕和正文里的 ctx 字样都不读",
    expected: { modelId: null, modelShortName: null, modelFullName: null, effort: null, contextUsage: null },
  },
  { address: "agy-long-tail", how: "最新一条带用量的回复在末尾 256KB、50 条之外，向前回扫照样找到", expected: { contextUsage: usageOf(620_000, 62) } },
])("agy：$how", async ({ address, expected }) => {
  expect(await telemetryOf(address)).toMatchObject(expected);
});

it("agy 的对话记录追加新一轮回复后，GET 换成新一轮的用量", async () => {
  expect((await telemetryOf("agy-live"))?.contextUsage).toEqual(usageOf(100_000, 10));
  appendRecord(started().recordFile("agy-live"), agyPlanner(9, { model: SONNET, input: 6_000, cacheRead: 874_000, output: 300 }, "第 4 轮：改完了，检查全绿。"));
  await vi.waitFor(async () => {
    expect((await telemetryOf("agy-live"))?.contextUsage).toEqual(usageOf(880_000, 88));
  }, { timeout: 3_000, interval: 100 });
});

/** 等事件流推来已用量是 usedTokens 的遥测事件；事件须过契约、是这个 AI 的。 */
async function waitForTelemetryEvent(feed: EventFeed, agentId: string, usedTokens: number): Promise<void> {
  await vi.waitFor(() => {
    const seen = feed.events.map((event) => ConversationEventSchema.parse(event));
    const hit = seen.find((event) => event.kind === "conversation_telemetry_updated" && event.telemetry.contextUsage?.usedTokens === usedTokens);
    expect(hit, `没收到 usedTokens=${String(usedTokens)}；已收到：${seen.map((event) => event.kind).join(", ")}；读流出错：${String(feed.failure())}`).toMatchObject({ agentId });
  }, { timeout: 1_500, interval: 50 });
}

it("压缩对话后事件流立即推送、GET 退回压缩后的用量；新回复写入后再按最新用量更新", async () => {
  const { server, recordFile } = started();
  const file = recordFile("claude-live");
  expect((await telemetryOf("claude-live"))?.contextUsage).toEqual(usageOf(237_000, 23.7));
  const feed = await openConversationFeed(server, "m1:claude-live");
  let probe = 10;
  await vi.waitFor(() => {
    probe += 1;
    appendRecord(file, ownerLine(probe, `probe ${String(probe)}`));
    expect(feed.events.some((event) => event["kind"] === "conversation_blocks_appended"), "对话事件流须已在跟读对话记录").toBe(true);
  }, { timeout: 2_000, interval: 350 });

  appendRecord(file, compactLine(30, 237_000, 41_000));
  await waitForTelemetryEvent(feed, "m1:claude-live", 41_000);
  expect((await telemetryOf("claude-live"))?.contextUsage).toEqual(usageOf(41_000, 4.1));

  appendRecord(file, replyLine(31, "claude-opus-5-5", { input: 3_000, cacheCreation: 9_000, cacheRead: 40_000 }, "high"));
  await waitForTelemetryEvent(feed, "m1:claude-live", 52_000);
  expect((await telemetryOf("claude-live"))?.contextUsage).toEqual(usageOf(52_000, 5.2));
});
