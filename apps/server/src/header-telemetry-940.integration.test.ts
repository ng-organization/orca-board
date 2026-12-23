// 验收测试：#940（#737 对话页头 1/2）第 2、3、4 条。只看外面看得到的：真后台 + 假 herdr-core，只经 HTTP。
// - 第 2 条：POST /work-groups/{groupId}/spawn 起 agy 工人与 claude_code 审查，看 terminal.run 的标签 orca.effort 与命令参数 --effort。
// - 第 3 条：GET /agents/{agentId}/conversation 的 telemetry（模型、强度、按满额窗口算的上下文用量，跳过 <synthetic>），
//   以及对话记录追加 compact_boundary / 新回复后 SSE conversation_telemetry_updated 与 GET 的回退和更新。
// - 第 4 条：agy 只认标签与 argv，contextUsage 恒为 null（假屏幕与 transcript 里都写着 ctx 字样）。
// 夹具见 header-telemetry-940-test-fixture.ts 与 testing/work-groups-855-test-fixture.ts。
import { ConversationEventSchema, GetConversationOutputSchema } from "@orca-board/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  appendRecord,
  apiGet,
  cleanupTelemetry,
  compactLine,
  openConversationFeed,
  ownerLine,
  replyLine,
  startTelemetryServer,
  syntheticLine,
  type FakeTerminal,
  type JsonRecord,
  type TelemetryServer,
} from "./header-telemetry-940-test-fixture.ts";
import { runCleanups, startGroup } from "./testing/work-groups-805-test-fixture.ts";
import { REMOTE, bootSpawn, createSpawnHarness, spawn, spawnOk, startedRun, workerBody } from "./testing/work-groups-855-test-fixture.ts";

const ONE_MILLION = 1_000_000;

function rec(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

/** 命令参数里每个 --effort 后面跟的值（--effort=x 也算），看有没有、有几个。 */
function effortArgs(argv: readonly string[]): readonly string[] {
  return argv.flatMap((arg, i) => {
    if (arg === "--effort") return [argv[i + 1] ?? "<missing>"];
    return arg.startsWith("--effort=") ? [arg.slice("--effort=".length)] : [];
  });
}

describe("#940 第 2 条 编排起角色记录 orca.effort", () => {
  afterEach(runCleanups);

  const CLAUDE_CODE_REVIEWER = '[roles.reviewer]\nai_program = "claude_code"\nmodel = "claude-opus-5-5"\n';
  const EXPLICIT_EFFORT_ROLES = `[roles.worker]\neffort = "xhigh"\n\n${CLAUDE_CODE_REVIEWER}effort = "max"\n`;

  it("#940 第 2 条 显式 role.effort：标签 orca.effort 取显式值（优先于模型后缀 -high），agy 与 claude_code 的命令都带且只带一次 --effort <level>", async () => {
    const h = await createSpawnHarness();
    const { server } = await bootSpawn(h, { roles: EXPLICIT_EFFORT_ROLES });
    const { groupId } = await startGroup(server);
    spawnOk(await spawn(server, groupId, workerBody({ name: "wk-940", ticket: 940 })), "spawn agy worker");
    spawnOk(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv-940", ticket: 940 }), "spawn claude_code reviewer");
    const worker = startedRun(h, 0);
    const reviewer = startedRun(h, 1);
    expect(worker.params.labels?.["orca.effort"], "agy 工人（gemini-helium-high + effort xhigh）").toBe("xhigh");
    expect(reviewer.params.labels?.["orca.effort"], "claude_code 审查（claude-opus-5-5 + effort max）").toBe("max");
    expect(effortArgs(worker.params.argv), `agy 工人的命令：${JSON.stringify(worker.params.argv)}`).toEqual(["xhigh"]);
    expect(effortArgs(reviewer.params.argv), `claude_code 审查的命令：${JSON.stringify(reviewer.params.argv)}`).toEqual(["max"]);
  });

  it("#940 第 2 条 没配 role.effort：模型带强度后缀（gemini-helium-high）时 orca.effort 取后缀 high；模型不带强度（claude-opus-5-5）时不写 orca.effort", async () => {
    const h = await createSpawnHarness();
    const { server } = await bootSpawn(h, { roles: CLAUDE_CODE_REVIEWER });
    const { groupId } = await startGroup(server);
    spawnOk(await spawn(server, groupId, workerBody({ name: "wk-940", ticket: 940 })), "spawn agy worker");
    spawnOk(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv-940", ticket: 940 }), "spawn claude_code reviewer");
    const worker = startedRun(h, 0);
    const reviewer = startedRun(h, 1);
    expect(worker.params.labels?.["orca.effort"]).toBe("high");
    expect(reviewer.params.labels ?? {}, "无强度时不写 orca.effort").not.toHaveProperty("orca.effort");
  });
});

// ───────── 第 3、4 条：对话遥测 ─────────
const AGY_TRANSCRIPT: readonly JsonRecord[] = [
  { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>how much context is left?</USER_REQUEST>" },
  { step_index: 1, type: "PLANNER_RESPONSE", content: "Status line says ctx 63% (126k/200k) used." },
];

const AGY_BASE = { app: "agy", records: AGY_TRANSCRIPT } as const;
const MANAGED_CLAUDE = { "orca.managed": "1", "orca.role": "reviewer", "orca.model": "claude-opus-5-5", "orca.effort": "max" };

const TERMINALS: readonly FakeTerminal[] = [
  {
    address: "t1", app: "claude-code", argv: ["claude"],
    records: [
      ownerLine(1, "please look at the failing build"),
      replyLine(2, "claude-sonnet-5-5", { input: 1_000, cacheCreation: 9_000, cacheRead: 40_000 }, "low"),
      ownerLine(3, "now fix it"),
      replyLine(4, "claude-opus-5-5", { input: 1_200, cacheCreation: 35_800, cacheRead: 200_000 }, "xhigh"),
      syntheticLine(5),
    ],
  },
  {
    address: "t2", app: "claude-code", argv: ["claude"],
    records: [ownerLine(1, "summarise the log"), replyLine(2, "claude-sonnet-5-5", { input: 5_000, cacheCreation: 15_000, cacheRead: 80_000 })],
  },
  {
    address: "t3", app: "claude-code", argv: ["claude", "--model", "claude-opus-5-5"], labels: MANAGED_CLAUDE,
    records: [ownerLine(1, "review the diff"), replyLine(2, "claude-sonnet-5-5", { input: 20_000, cacheCreation: 80_000, cacheRead: 200_000 }, "low")],
  },
  { ...AGY_BASE, address: "t4", argv: ["agy"], labels: { "orca.managed": "1", "orca.model": "gemini-4-neon-high", "orca.effort": "max" } },
  { ...AGY_BASE, address: "t5", argv: ["agy"], labels: { "orca.managed": "1", "orca.model": "gemini-4-neon-xhigh" } },
  { ...AGY_BASE, address: "t6", argv: ["agy", "--model", "gemini-helium-high"] },
  { ...AGY_BASE, address: "t7", argv: ["agy", "--model", "gemini-4-carbon-high", "--effort", "low"] },
  { ...AGY_BASE, address: "t8", argv: ["agy"] },
  {
    address: "t9", app: "claude-code", argv: ["claude"],
    records: [ownerLine(1, "keep going"), replyLine(2, "claude-opus-5-5", { input: 2_000, cacheCreation: 35_000, cacheRead: 200_000 }, "high")],
  },
];

let telemetryServer: TelemetryServer | null = null;

function started(): TelemetryServer {
  if (telemetryServer === null) throw new Error("telemetry server was not started");
  return telemetryServer;
}

beforeAll(async () => {
  telemetryServer = await startTelemetryServer({ terminals: TERMINALS });
});

afterAll(cleanupTelemetry);

/** GET 对话：200、输出过契约 GetConversationOutputSchema、带 telemetry 对象；返回 telemetry。 */
async function telemetryOf(address: string): Promise<JsonRecord> {
  const reply = await apiGet(started().server, `/agents/${encodeURIComponent(`m1:${address}`)}/conversation`);
  expect(reply.status, reply.text.slice(0, 400)).toBe(200);
  const parsed = GetConversationOutputSchema.safeParse(reply.body);
  expect(parsed.error?.issues ?? [], "GET conversation 的输出须过 GetConversationOutputSchema").toEqual([]);
  const telemetry = rec(reply.body)["telemetry"];
  expect(telemetry, `m1:${address} 的 GET conversation 没有 telemetry：${reply.text.slice(0, 300)}`).toBeTypeOf("object");
  return rec(telemetry);
}

function expectContextUsage(telemetry: JsonRecord, usedTokens: number, usedPct: number): void {
  const usage = rec(telemetry["contextUsage"]);
  expect(usage, `contextUsage：${JSON.stringify(telemetry["contextUsage"])}`).toMatchObject({ usedTokens, maxTokens: ONE_MILLION });
  expect(usage["usedPct"]).toBeCloseTo(usedPct, 6);
}

describe("#940 第 3 条 Claude Code 对话遥测", () => {
  it("#940 第 3 条 手动起的 Claude Code：取最新非 <synthetic> 回复的 model 与 effort，上下文用量 = 三项输入之和按 1M 满额算（237k → 23.7%）", async () => {
    const telemetry = await telemetryOf("t1");
    expect(telemetry).toMatchObject({ modelId: "claude-opus-5-5", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5", effort: "xhigh" });
    expectContextUsage(telemetry, 237_000, 23.7);
  });

  it("#940 第 3 条 手动起的 Claude Code 对话记录不报强度时 effort 为 null（不猜），模型与用量照常", async () => {
    const telemetry = await telemetryOf("t2");
    expect(telemetry).toMatchObject({ modelId: "claude-sonnet-5-5", modelShortName: "Sonnet 5.5", modelFullName: "Claude Sonnet 5.5", effort: null });
    expectContextUsage(telemetry, 100_000, 10);
  });

  it("#940 第 3 条 编排起的 Claude Code（orca.managed=1）：modelId / effort 以 orca.model / orca.effort 为准，上下文用量仍取对话记录", async () => {
    const telemetry = await telemetryOf("t3");
    expect(telemetry).toMatchObject({ modelId: "claude-opus-5-5", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5", effort: "max" });
    expectContextUsage(telemetry, 300_000, 30);
  });

  it("#940 第 3 条 追加 compact_boundary 后 SSE 立即推 conversation_telemetry_updated、GET 同步退回 postTokens；新回复写入后再按最新 usage 更新", async () => {
    const { server, recordFile } = started();
    const file = recordFile("t9");
    expectContextUsage(await telemetryOf("t9"), 237_000, 23.7);
    const feed = await openConversationFeed(server, "m1:t9");
    let probe = 10;
    await vi.waitFor(() => {
      probe += 1;
      appendRecord(file, ownerLine(probe, `probe ${String(probe)}`));
      expect(feed.events.some((e) => e["kind"] === "conversation_blocks_appended"), "对话事件流须已在跟读对话记录").toBe(true);
    }, { timeout: 2_000, interval: 350 });

    const telemetryEvent = (usedTokens: number) => async (): Promise<JsonRecord> =>
      vi.waitFor(() => {
        const hit = feed.events.find((e) => e["kind"] === "conversation_telemetry_updated" && rec(rec(e["telemetry"])["contextUsage"])["usedTokens"] === usedTokens);
        expect(hit, `没收到 usedTokens=${String(usedTokens)} 的 conversation_telemetry_updated；已收到：${feed.events.map((e) => String(e["kind"])).join(", ")}；读流出错：${String(feed.failure())}`).toBeDefined();
        return hit ?? {};
      }, { timeout: 1_500, interval: 50 });

    appendRecord(file, compactLine(30, 237_000, 41_000));
    const afterCompact = await telemetryEvent(41_000)();
    expect(ConversationEventSchema.safeParse(afterCompact).error?.issues ?? [], "事件须过 ConversationEventSchema").toEqual([]);
    expect(afterCompact["agentId"]).toBe("m1:t9");
    expectContextUsage(await telemetryOf("t9"), 41_000, 4.1);

    appendRecord(file, replyLine(31, "claude-opus-5-5", { input: 3_000, cacheCreation: 9_000, cacheRead: 40_000 }, "high"));
    await telemetryEvent(52_000)();
    expectContextUsage(await telemetryOf("t9"), 52_000, 5.2);
  });
});

describe("#940 第 4 条 agy 遥测不猜上下文", () => {
  it.each([
    { address: "t4", how: "编排起：orca.model + 显式 orca.effort", expected: { modelId: "gemini-4-neon-high", modelShortName: "Neon", modelFullName: "Gemini 4 Neon", effort: "max" } },
    { address: "t5", how: "编排起：只有 orca.model，强度从后缀拆", expected: { modelId: "gemini-4-neon-xhigh", modelShortName: "Neon", modelFullName: "Gemini 4 Neon", effort: "xhigh" } },
    { address: "t6", how: "手动起：argv --model，强度从后缀拆", expected: { modelId: "gemini-helium-high", modelShortName: "Helium", modelFullName: "Gemini Helium", effort: "high" } },
    { address: "t7", how: "手动起：argv --effort 优先于模型后缀", expected: { modelId: "gemini-4-carbon-high", modelShortName: "Carbon", modelFullName: "Gemini 4 Carbon", effort: "low" } },
    { address: "t8", how: "手动起：argv 里没有 --model / --effort", expected: { modelId: null, modelShortName: null, modelFullName: null, effort: null } },
  ])("#940 第 4 条 $how（m1:$address）：模型与强度照标签 / argv，contextUsage 恒为 null（屏幕和记录里的 ctx 字样不读）", async ({ address, expected }) => {
    const telemetry = await telemetryOf(address);
    expect(telemetry).toMatchObject(expected);
    expect(telemetry["contextUsage"]).toBeNull();
  });
});
