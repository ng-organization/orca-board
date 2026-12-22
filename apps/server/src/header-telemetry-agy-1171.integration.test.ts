// 验收测试：#1171 第 1 条（接口层）。只看外面看得到的：真后台 + 假 herdr-core（header-telemetry-940-test-fixture.ts），只经 HTTP。
// agy 终端的会话定位指到临时目录里的 transcript.jsonl（造数照本机 agy 实测字段，见 agy-transcript-1171-test-fixture.ts）：
// - GET /agents/{agentId}/conversation 的 telemetry.contextUsage = 最新一轮 PLANNER_RESPONSE 的 input_tokens + cache_read_tokens，
//   按模型元数据表里的窗口（claude-* 1M）算百分比，过 70% 黄、过 90% 红；缺 cache_read_tokens 按 0 算；
// - 最新一条带用量的记录在末尾 256KB 之外（后面跟着一大串不带用量的报错与重试）时向前回扫照样找到；
// - 追加新一轮回复后，GET 跟着换成新一轮的用量；
// - 窗口未知的模型仍回 contextUsage: null。假屏幕上一直写着「ctx 87% (174k/200k)」，接口里不许出现这组数。
import { GetConversationOutputSchema, classifyContextUsageLevel } from "@orca-board/contract";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agyLongTailAfter, agyPlanner, agyRounds } from "./agy-transcript-1171-test-fixture.ts";
import {
  apiGet, appendRecord, cleanupTelemetry, startTelemetryServer, type FakeTerminal, type JsonRecord, type TelemetryServer,
} from "./header-telemetry-940-test-fixture.ts";

const SONNET = "claude-sonnet-5-5-high";
const OPUS = "claude-opus-5-5-high";
const UNKNOWN = "orca-unknown-model-1171";
const managed = (model: string): Readonly<Record<string, string>> => ({ "orca.managed": "1", "orca.role": "worker", "orca.model": model });

const TERMINALS: readonly FakeTerminal[] = [
  {
    address: "c1", app: "agy", argv: ["agy"], labels: managed(SONNET),
    records: agyRounds(SONNET, [{ input: 16_815, cacheRead: 0, output: 637 }, { input: 2_896, cacheRead: 170_800, output: 347 }], { input: 5_388, cacheRead: 444_612, output: 560 }),
  },
  {
    address: "c2", app: "agy", argv: ["agy", "--model", OPUS, "--mode", "auto"],
    records: agyRounds(OPUS, [{ input: 20_000, cacheRead: 300_000, output: 400 }], { input: 2_684, cacheRead: 747_316, output: 594 }),
  },
  {
    address: "c3", app: "agy", argv: ["agy"], labels: managed(OPUS),
    records: agyRounds(OPUS, [{ input: 3_000, cacheRead: 600_000, output: 500 }], { input: 930_000, output: 210 }),
  },
  {
    address: "c4", app: "agy", argv: ["agy"], labels: managed(OPUS),
    records: agyLongTailAfter(agyRounds(OPUS, [{ input: 4_000, cacheRead: 100_000, output: 300 }], { input: 12_000, cacheRead: 608_000, output: 450 }), 90),
  },
  {
    address: "c5", app: "agy", argv: ["agy"], labels: managed(SONNET),
    records: agyRounds(SONNET, [], { input: 1_500, cacheRead: 98_500, output: 120 }),
  },
  {
    address: "c6", app: "agy", argv: ["agy"], labels: managed(UNKNOWN),
    records: agyRounds(UNKNOWN, [{ input: 2_000, cacheRead: 40_000, output: 100 }], { input: 5_000, cacheRead: 169_000, output: 200 }),
  },
];

let started: TelemetryServer | null = null;
const live = (): TelemetryServer => {
  if (started === null) throw new Error("#1171 telemetry server was not started");
  return started;
};

beforeAll(async () => {
  started = await startTelemetryServer({ terminals: TERMINALS });
});

afterAll(cleanupTelemetry);

function rec(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

/** GET 对话：200、过契约、带 telemetry；返回 telemetry。 */
async function telemetryOf(address: string): Promise<JsonRecord> {
  const reply = await apiGet(live().server, `/agents/${encodeURIComponent(`m1:${address}`)}/conversation`);
  expect(reply.status, reply.text.slice(0, 400)).toBe(200);
  expect(GetConversationOutputSchema.safeParse(reply.body).error?.issues ?? [], "输出须过 GetConversationOutputSchema").toEqual([]);
  expect(reply.text, "接口里不许出现假屏幕上的 174k / 87%").not.toMatch(/174000|174k|87%/u);
  return rec(rec(reply.body)["telemetry"]);
}

/** 期望的 contextUsage：已用、1M 上限、按满额窗口算的百分比（容差 1e-6）。 */
const usageOf = (usedTokens: number, usedPct: number): JsonRecord => ({ usedTokens, maxTokens: 1_000_000, usedPct: expect.closeTo(usedPct, 6) });

describe("#1171 第 1 条 agy 对话记录里的上下文用量", () => {
  it.each([
    { address: "c1", how: "编排起 Sonnet：三轮里取最新一轮 5,388 + 444,612", model: SONNET, used: 450_000, pct: 45, level: "normal" },
    { address: "c2", how: "手动起 Opus（argv --model）：取最新一轮 2,684 + 747,316", model: OPUS, used: 750_000, pct: 75, level: "warning" },
    { address: "c3", how: "编排起 Opus：最新一轮不带 cache_read_tokens，按 930,000 + 0 算", model: OPUS, used: 930_000, pct: 93, level: "critical" },
  ])("#1171 第 1 条 $how → $pct%（$level）", async ({ address, model, used, pct, level }) => {
    const telemetry = await telemetryOf(address);
    expect(telemetry["modelId"]).toBe(model);
    expect(telemetry["contextUsage"]).toEqual(usageOf(used, pct));
    expect(classifyContextUsageLevel(Number(rec(telemetry["contextUsage"])["usedPct"]))).toBe(level);
  });

  it("#1171 第 1 条 最新一条带用量的回复在末尾 256KB、50 条之外（后面是 90 次报错与贴长日志重试）：向前回扫找到 12,000 + 608,000 → 62%", async () => {
    expect((await telemetryOf("c4"))["contextUsage"]).toEqual(usageOf(620_000, 62));
  });

  it("#1171 第 1 条 对话记录追加新一轮带用量的回复后，GET 换成新一轮的用量（10% → 88%）", async () => {
    expect((await telemetryOf("c5"))["contextUsage"]).toEqual(usageOf(100_000, 10));
    appendRecord(live().recordFile("c5"), agyPlanner(9, { model: SONNET, input: 6_000, cacheRead: 874_000, output: 300 }, "第 4 轮：改完了，检查全绿。"));
    await vi.waitFor(async () => {
      expect((await telemetryOf("c5"))["contextUsage"]).toEqual(usageOf(880_000, 88));
    }, { timeout: 3_000, interval: 100 });
  });

  it("#1171 第 1 条 窗口未知的模型：记录里有用量也回 contextUsage: null（不猜窗口），模型照常显示", async () => {
    const telemetry = await telemetryOf("c6");
    expect(telemetry["modelId"]).toBe(UNKNOWN);
    expect(telemetry["contextUsage"]).toBeNull();
  });
});
