// #978 验收预写（验收标准 2：白名单转存、by-pid、refreshInterval 防假刷新与埋错 #1）：
// 直接起 packages/host-runtime/src/claude-statusline/bridge.ts，按小单的环境变量约定喂模拟的 statusLine JSON，只看落盘结果：
// <stateDir>/claude-session-quota/<sessionId>.json 与 by-pid/<claudePid>.json 只含各自 5 个白名单字段、不含邮箱与家目录路径；
// 埋错 #1 用预加载模块让待落盘的 JSON 文本带上邮箱与家目录路径（模拟白名单失效），防泄露门禁必须拒绝落盘、状态栏输出不受影响；
// 连续喂相同额度时 receivedAt 不变，额度数值或 resets_at 变了才更新；另起子进程记下桥接脚本加载的全部模块，不得含 zod / @orpc，
// 冷启动加转存的耗时也要在合理上限内。共用桩见 statusline-bridge.integration-helper.ts。
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  RESET_5H, RESET_7D, bridgeEnv, makeBridgeDirs, quotaFileOf, readJsonObject, readTree, removeBridgeDirs, runBridge, statusLinePayload, writePreload,
  type BridgeDirs, type QuotaSample,
} from "./statusline-bridge.integration-helper.ts";

afterEach(removeBridgeDirs);

const LEAK_EMAIL = "verify-978@example.com";
const LEAK_HOME = "/Users/orca-verify-978/work/project";
/** 喂进去的费用，也是「不许出现」的那一项。整数部分四位以上：时间戳里小数点前最多两位数字（秒），怎么都拼不出它（#1407）。 */
const LEAK_COST_USD = 64_210.37;
const NOISY_FIELDS = {
  cwd: LEAK_HOME,
  transcript_path: "/home/orca-verify-978/.claude/projects/p/abc.jsonl",
  model: { id: "claude-verify-978-model", display_name: "Verify Model 978" },
  workspace: { current_dir: LEAK_HOME, project_dir: LEAK_HOME },
  cost: { total_cost_usd: LEAK_COST_USD, total_duration_ms: 978_000 },
  account: { email: LEAK_EMAIL },
  output_style: { name: "default" },
};
const FORBIDDEN_TEXT = [LEAK_EMAIL, "example.com", "orca-verify-978", "/Users/", "/home/", "claude-verify-978-model", "Verify Model 978", "total_cost", String(LEAK_COST_USD)];
const QUOTA_KEYS = ["fiveHour", "receivedAt", "schemaVersion", "sessionId", "sevenDay"];
const PID_INDEX_KEYS = ["pid", "procStartTicks", "schemaVersion", "sessionId", "updatedAt"];
const sampleOf = (sessionId: string, overrides: Partial<QuotaSample> = {}): QuotaSample => ({
  sessionId, fivePct: 23.5, fiveReset: RESET_5H, sevenPct: 41.2, sevenReset: RESET_7D, ...overrides,
});
const isoOf = (epochSeconds: number): string => new Date(epochSeconds * 1_000).toISOString();

async function forbiddenHits(dirs: BridgeDirs, needles: readonly string[] = FORBIDDEN_TEXT): Promise<readonly string[]> {
  const hits: string[] = [];
  for (const [rel, text] of await readTree(dirs.stateDir)) hits.push(...needles.filter((needle) => text.includes(needle)).map((needle) => `${rel}: ${needle}`));
  return hits;
}

it("AC2 白名单转存：喂入含邮箱、家目录路径、工作目录 / 对话文件路径 / 模型 / 费用等字段的 statusLine JSON，<sessionId>.json 与 by-pid/<pid>.json 只含各自 5 个白名单字段", async () => {
  const dirs = await makeBridgeDirs();
  const sessionId = "verify-978-whitelist";
  const run = await runBridge({ env: bridgeEnv(dirs, "cat > /dev/null; printf 'status-ok'"), stdin: statusLinePayload(sampleOf(sessionId), NOISY_FIELDS), viaShell: true });
  expect({ code: run.code, stdout: run.stdout.toString("utf8"), stderr: run.stderr.toString("utf8") }).toEqual({ code: 0, stdout: "status-ok", stderr: "" });
  const { receivedAt, ...record } = await readJsonObject(quotaFileOf(dirs, sessionId));
  expect([...Object.keys(record), "receivedAt"].sort()).toEqual(QUOTA_KEYS);
  expect(record).toEqual({
    schemaVersion: 1, sessionId,
    fiveHour: { status: "measured", usedPct: 23.5, resetsAt: isoOf(RESET_5H) },
    sevenDay: { status: "measured", usedPct: 41.2, resetsAt: isoOf(RESET_7D) },
  });
  expect(typeof receivedAt === "string" && Number.isFinite(Date.parse(receivedAt))).toBe(true);
  const index = await readJsonObject(join(dirs.byPidDir, `${String(process.pid)}.json`));
  expect(Object.keys(index).sort()).toEqual(PID_INDEX_KEYS);
  expect(index).toMatchObject({ schemaVersion: 1, pid: process.pid, sessionId });
  expect(index["procStartTicks"] === null || typeof index["procStartTicks"] === "number").toBe(true);
  const updatedAt = index["updatedAt"];
  expect(typeof updatedAt === "string" && Number.isFinite(Date.parse(updatedAt))).toBe(true);
  expect(await forbiddenHits(dirs)).toEqual([]);
});

/** 真的撞过的那一刻（#1407）：秒的个位是 9、毫秒以 78 开头，时间戳文本里正好含着 9.78。 */
const COLLIDING_NOW = "2026-12-23T05:08:49.783Z";

it("#1407 落盘时间停在会撞的那一刻：旧名单里的 9.78 会把时间戳当成泄露，现在的名单不会", async () => {
  const dirs = await makeBridgeDirs();
  const sessionId = "verify-978-frozen-clock";
  const preload = await writePreload(dirs, "frozen-clock.mjs", `Date.now = () => ${String(Date.parse(COLLIDING_NOW))};\n`);
  const run = await runBridge({ env: bridgeEnv(dirs, "cat > /dev/null"), stdin: statusLinePayload(sampleOf(sessionId), NOISY_FIELDS), preload });
  expect(run.code).toBe(0);
  expect(await readJsonObject(quotaFileOf(dirs, sessionId))).toMatchObject({ receivedAt: COLLIDING_NOW });
  expect(await readJsonObject(join(dirs.byPidDir, `${String(process.pid)}.json`))).toMatchObject({ updatedAt: COLLIDING_NOW });
  expect((await forbiddenHits(dirs, ["9.78"])).toSorted()).toEqual([
    `claude-session-quota/by-pid/${String(process.pid)}.json: 9.78`, `claude-session-quota/${sessionId}.json: 9.78`,
  ]);
  expect(String(LEAK_COST_USD)).toMatch(/^\d{4,}\.\d+$/u);
  expect(await forbiddenHits(dirs)).toEqual([]);
});

/** 模拟白名单失效：凡是序列化带 sessionId 的对象（即将落盘的额度记录与 by-pid 索引），都把邮箱与家目录路径塞进 JSON 文本。 */
const LEAKY_SERIALIZER = `
const original = JSON.stringify;
const leak = { leakedEmail: ${JSON.stringify(LEAK_EMAIL)}, leakedCwd: ${JSON.stringify(LEAK_HOME)} };
JSON.stringify = function leakyStringify(value, replacer, space) {
  const target = value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "sessionId") ? { ...value, ...leak } : value;
  return original.call(JSON, target, replacer, space);
};
`;

it("AC2 埋错 #1：白名单失效让邮箱与家目录路径进入待落盘文本时，防泄露门禁拒绝落盘，状态栏输出与退出码不受影响", async () => {
  const [control, planted] = [await makeBridgeDirs(), await makeBridgeDirs()];
  const sessionId = "verify-978-planted";
  const stdin = statusLinePayload(sampleOf(sessionId), NOISY_FIELDS);
  const prevCmd = "cat > /dev/null; printf 'line-1\\n'; exit 0";
  const clean = await runBridge({ env: bridgeEnv(control, prevCmd), stdin });
  expect(existsSync(quotaFileOf(control, sessionId))).toBe(true);
  const preload = await writePreload(planted, "leaky-serializer.mjs", LEAKY_SERIALIZER);
  const leaky = await runBridge({ env: bridgeEnv(planted, prevCmd), stdin, preload });
  expect({ code: leaky.code, stdout: leaky.stdout.toString("utf8"), stderr: leaky.stderr.toString("utf8") }).toEqual({
    code: clean.code, stdout: clean.stdout.toString("utf8"), stderr: "",
  });
  expect(existsSync(quotaFileOf(planted, sessionId))).toBe(false);
  expect(await forbiddenHits(planted)).toEqual([]);
});

it("AC2 refreshInterval 防假刷新：连续喂入相同 rate_limits 时 receivedAt 保持不变，额度数值或 resets_at 变化后才更新", async () => {
  const dirs = await makeBridgeDirs();
  const sessionId = "verify-978-refresh";
  const feed = async (overrides: Partial<QuotaSample>): Promise<string> => {
    const run = await runBridge({ env: bridgeEnv(dirs, "cat > /dev/null"), stdin: statusLinePayload(sampleOf(sessionId, overrides)) });
    expect(run.code).toBe(0);
    return String((await readJsonObject(quotaFileOf(dirs, sessionId)))["receivedAt"]);
  };
  const first = await feed({});
  const firstText = await readFile(quotaFileOf(dirs, sessionId), "utf8");
  expect([await feed({}), await feed({})]).toEqual([first, first]);
  expect(await readFile(quotaFileOf(dirs, sessionId), "utf8")).toBe(firstText);
  const afterPct = await feed({ fivePct: 24 });
  expect(afterPct).not.toBe(first);
  expect(Date.parse(afterPct)).toBeGreaterThanOrEqual(Date.parse(first));
  expect(await feed({ fivePct: 24 })).toBe(afterPct);
  const afterReset = await feed({ fivePct: 24, sevenReset: RESET_7D + 3_600 });
  expect(afterReset).not.toBe(afterPct);
  expect(await readJsonObject(quotaFileOf(dirs, sessionId))).toMatchObject({
    receivedAt: afterReset, fiveHour: { usedPct: 24 }, sevenDay: { resetsAt: isoOf(RESET_7D + 3_600) },
  });
});

/** 记下桥接进程解析过的每个模块地址（含 node: 内置与动态导入），写到 ORCA_VERIFY_978_MODULE_LOG 指的文件。 */
const MODULE_LOGGER = `
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
const logFile = process.env.ORCA_VERIFY_978_MODULE_LOG;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    appendFileSync(logFile, resolved.url + "\\n");
    return resolved;
  },
});
`;

it("AC2 独立子进程运行 bridge.ts：已加载模块清单绝不含 zod / @orpc，冷启动加转存耗时在合理上限内", async () => {
  const dirs = await makeBridgeDirs();
  const logFile = join(dirs.root, "modules.log");
  const preload = await writePreload(dirs, "module-logger.mjs", MODULE_LOGGER);
  const traced = await runBridge({ env: bridgeEnv(dirs, "printf ok", { ORCA_VERIFY_978_MODULE_LOG: logFile }), stdin: statusLinePayload(sampleOf("verify-978-modules")), preload });
  expect(traced.code).toBe(0);
  expect(existsSync(quotaFileOf(dirs, "verify-978-modules"))).toBe(true);
  const modules = (await readFile(logFile, "utf8")).split("\n").filter((line) => line.length > 0);
  expect(modules.some((url) => url.includes("session-quota-record"))).toBe(true);
  expect(modules.filter((url) => /[/@]zod[/@]|\/zod$|@orpc/u.test(url))).toEqual([]);
  const timings: number[] = [];
  for (const n of [1, 2, 3]) {
    const sessionId = `verify-978-cold-${String(n)}`;
    const run = await runBridge({ env: bridgeEnv(dirs, "printf ok"), stdin: statusLinePayload(sampleOf(sessionId, { fivePct: n })) });
    expect({ code: run.code, written: existsSync(quotaFileOf(dirs, sessionId)) }).toEqual({ code: 0, written: true });
    timings.push(run.ms);
  }
  expect(Math.min(...timings)).toBeLessThan(1_500);
});
