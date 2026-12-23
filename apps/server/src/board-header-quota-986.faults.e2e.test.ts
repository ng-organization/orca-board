import { spawnSync } from "node:child_process";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { readSheetText, readTierTokens } from "./board-header-model-context-943-cases-test-fixture.ts";
import { countRedDots } from "./board-header-model-context-943-measure-test-fixture.ts";
import { DESKTOP } from "./board-header-model-context-943-test-fixture.ts";
import {
  byteView, mtimeOf, movePidIndex, pidIndexFileOf, ratesOf, readJsonObject, readJsonOrNull, recordFileOf, repointPidIndex,
} from "./board-header-quota-986-dump-test-fixture.ts";
import { startQuotaWorld986, type QuotaWorld986, type Window986 } from "./board-header-quota-986-test-fixture.ts";

// #986 验收测试（#972 对话额度 4/4）第 1 条第 3 点 + 第 2 条（埋错 #2），夹具同 board-header-quota-986.e2e.test.ts（假 Claude → 真包装脚本 → 真后台 → 真看板）。
// - 埋错 #2：先让真链路把额度对上（正对照），再把 by-pid 与 session_id 的对应关系弄错——指向一个不存在的 session_id、记到终端进程树以外的
//   进程号下、或指到另一个对话的 session_id——看板与接口都对不上目标额度（显示「—」或别人的数），说明对应关系一旦写错端到端必红；
//   之后假 Claude 再喂一次（额度没变），包装脚本把 by-pid 改回正确的 session_id，看板又对上。
//   注：#1193 修好后对话服务已能读取 CLAUDE_CONFIG_DIR/sessions/<pid>.json；m1 设 skipSessionFile: true 不写会话登记文件，
//   以隔离对话服务的 fallbackSessionId 兜底，确保纯 by-pid 埋错用例只测 by-pid 对应关系。
// - refreshInterval：过期阈值配成 60 秒（quota.session_self_reported_stale_seconds 允许的最小值）。后台、页面（Playwright 时钟）与桥接进程
//   （经 NODE_OPTIONS 预加载拨 Date.now）三只钟一起往前拨，每 5 秒按 Claude Code 的 refreshInterval 重复喂同一份额度：
//   转存文件一字不改、receivedAt 不刷新；越过阈值后看板明确显示「已过期 · 截至 …」，7 天 88% 的小红点灭掉。
//   桥接若每次都把 receivedAt 写成现在，看板就会一直是「截至刚刚」——本条必红。

const SID = {
  m1: "0195c8b4-0986-7000-8000-0000000000e1", m2: "0195c8b4-0986-7000-8000-0000000000e2",
  r1: "0195c8b4-0986-7000-8000-0000000000f1", wrong: "0195c8b4-0986-7000-8000-00000000dead",
} as const;
const SEATS = [
  { address: "m1", name: "mapping-target", sessionId: SID.m1, skipSessionFile: true },
  { address: "m2", name: "mapping-other", sessionId: SID.m2 },
  { address: "r1", name: "refresh-interval", sessionId: SID.r1 },
];
const LABELS = {
  "zh-CN": { trigger: /上下文用量/u, title: "模型与用量" },
  en: { trigger: /context usage/iu, title: "Model & usage" },
} as const;
const TARGET = ratesOf(61, 72);
const OTHER = ratesOf(9, 15);
const STALE_SECONDS = 60;
const TICK_MS = 5_000;

let liveWorld: QuotaWorld986 | null = null;
beforeAll(async () => { liveWorld = await startQuotaWorld986(SEATS, LABELS, `[quota]\nsession_self_reported_stale_seconds = ${String(STALE_SECONDS)}\n`); });
afterAll(async () => { await liveWorld?.close(); });

function world(): QuotaWorld986 {
  if (liveWorld === null) throw new Error("#986 world was not started");
  return liveWorld;
}

const AgentQuotaSchema = z.looseObject({ status: z.string(), dataUpdatedAt: z.string().nullable(), stale: z.boolean() });
async function apiQuota(address: string): Promise<z.infer<typeof AgentQuotaSchema>> {
  const reply = await world().quota(address);
  expect(reply.status, reply.text).toBe(200);
  return parseJson(reply.text, AgentQuotaSchema);
}

const TARGET_RE = /5\s*小时\s*61%[\s\S]*7\s*天\s*72%/u;

/** 收起再打开详情（打开时看板重拉额度），直到详情文字满足 want。 */
async function sheetUntil(win: Window986, want: RegExp, message: string): Promise<string> {
  await expect.poll(async () => { await win.reopenDetails(); return readSheetText(win.sheet); }, { message, timeout: 10_000 }).toMatch(want);
  return readSheetText(win.sheet);
}

/** 正对照：真链路喂一次目标额度，看板对上「5 小时 61% / 7 天 72%」，by-pid 指向目标会话。 */
async function matchedTarget(): Promise<Window986> {
  const w = world();
  await w.feed("m1", SID.m1, TARGET);
  expect(readJsonObject(pidIndexFileOf(w.claude.stateDir, w.seat("m1").claude.pid))["sessionId"], "正对照：by-pid 指向目标会话").toBe(SID.m1);
  const win = await w.open(DESKTOP, "zh-CN");
  await win.openAgent("m1");
  await sheetUntil(win, TARGET_RE, "正对照：对应关系正确时看板对上目标额度");
  return win;
}

/** 埋错之后：看板对不上目标额度，账号额度一栏是「—」，接口 unidentified；再喂一次（额度没变）就被包装脚本改回来。 */
async function expectUnmatchedThenHealed(win: Window986): Promise<void> {
  const text = await sheetUntil(win, /账号额度\s*—/u, "埋错后：账号额度一栏显示 —");
  expect.soft(text, "埋错后：看板上找不到目标额度 61%").not.toMatch(/61%/u);
  expect.soft((await apiQuota("m1")).status, "埋错后：接口 unidentified").toBe("unidentified");
  await world().feed("m1", SID.m1, TARGET);
  expect.soft(readJsonObject(pidIndexFileOf(world().claude.stateDir, world().seat("m1").claude.pid))["sessionId"], "再喂一次：by-pid 改回目标会话").toBe(SID.m1);
  await sheetUntil(win, TARGET_RE, "再喂一次：看板又对上目标额度");
}

it("#986 第 2 条 埋错 #2（by-pid 指向错的 session_id）：同一个 Claude 进程的 by-pid 改指一个没有转存的 session_id，看板对不上目标额度、显示「—」", async () => {
  const win = await matchedTarget();
  try {
    const pidFile = pidIndexFileOf(world().claude.stateDir, world().seat("m1").claude.pid);
    repointPidIndex(world().claude.stateDir, world().seat("m1").claude.pid, SID.wrong);
    expect(readJsonObject(pidFile)["sessionId"], "埋错已生效：by-pid 指向没有转存的 session_id").toBe(SID.wrong);
    await expectUnmatchedThenHealed(win);
  } finally {
    await win.close();
  }
});

it("#986 第 2 条 埋错 #2（by-pid 记在错的进程号下）：索引挪到终端进程树以外的进程号（例如已退出的桥接进程自己），看板对不上目标额度、显示「—」", async () => {
  const win = await matchedTarget();
  try {
    const exitedPid = spawnSync("/usr/bin/true").pid;
    const claudePid = world().seat("m1").claude.pid;
    movePidIndex(world().claude.stateDir, claudePid, exitedPid);
    expect(readJsonOrNull(pidIndexFileOf(world().claude.stateDir, claudePid)), "埋错已生效：Claude 进程号下已没有 by-pid 索引").toBeNull();
    await expectUnmatchedThenHealed(win);
  } finally {
    await win.close();
  }
});

it("#986 第 2 条 埋错 #2（错配的 session_id）：by-pid 指到另一个对话的 session_id，看板显示的是别人的额度（5 小时 9%），对不上目标额度", async () => {
  const w = world();
  await w.feed("m2", SID.m2, OTHER);
  const win = await matchedTarget();
  try {
    repointPidIndex(w.claude.stateDir, w.seat("m1").claude.pid, SID.m2);
    const text = await sheetUntil(win, /5\s*小时\s*9%/u, "错配后：看板显示另一个对话的 5 小时 9%");
    expect.soft(text, "错配后：看板上找不到目标额度 61%").not.toMatch(/61%/u);
    expect((await apiQuota("m1")).dataUpdatedAt, "错配后：接口「截至」是另一个对话的 receivedAt").toBe(readJsonObject(recordFileOf(w.claude.stateDir, SID.m2))["receivedAt"]);
  } finally {
    await win.close();
  }
});

it(`#986 第 1 条 refreshInterval 每 ${String(TICK_MS / 1_000)} 秒重复喂同一份额度、越过 ${String(STALE_SECONDS)} 秒过期阈值：转存与 receivedAt 不刷新，看板明确显示「已过期 · 截至 …」，高用量小红点灭掉`, async () => {
  const w = world();
  const rates = ratesOf(12, 88);
  const first = await w.feed("r1", SID.r1, rates);
  const file = recordFileOf(w.claude.stateDir, SID.r1);
  const [recordText, mtime] = [JSON.stringify(readJsonObject(file)), mtimeOf(file)];
  const win = await w.open(DESKTOP, "zh-CN", { clock: true });
  try {
    await win.openAgent("r1");
    const fresh = await sheetUntil(win, /截至刚刚/u, "刚喂入：截至刚刚");
    expect.soft(fresh, "刚喂入：不标已过期，7 天 88%").toMatch(/7\s*天\s*88%/u);
    const tokens = await readTierTokens(win.page);
    const reds = [tokens.dangerSolid, tokens.dangerFg, tokens.errorFg];
    await expect.poll(() => countRedDots(win.triggerBehindSheet, reds), { message: "刚喂入：7 天 88% 让页头小红点亮着", timeout: 4_000 }).toBe(1);
    for (let elapsed = 0; elapsed < (STALE_SECONDS + 5) * 1_000; elapsed += TICK_MS) {
      await w.advance(win, TICK_MS);
      const tick = await w.feed("r1", SID.r1, rates);
      expect.soft(byteView(tick), `第 ${String(elapsed / TICK_MS + 1)} 次重复喂：状态栏输出与第一次逐字节一致`).toEqual(byteView(first));
    }
    expect.soft(JSON.stringify(readJsonObject(file)), "重复喂同一份额度：转存一字不改（receivedAt 没刷新）").toBe(recordText);
    expect.soft(mtimeOf(file), "重复喂同一份额度：转存文件根本没重写").toBe(mtime);
    const expired = await sheetUntil(win, /已过期\s*·\s*截至\s*1\s*分钟前/u, "越过阈值：看板明确显示「已过期 · 截至 1 分钟前」");
    expect.soft(expired, "已过期后旧的 7 天 88% 照样显示").toMatch(/7\s*天\s*88%/u);
    await expect.poll(() => countRedDots(win.triggerBehindSheet, reds), { message: "越过阈值：页头小红点灭掉", timeout: 4_000 }).toBe(0);
    expect(await apiQuota("r1"), "接口：stale 且「截至」仍是第一次收到的时间").toMatchObject({ status: "matched", stale: true, dataUpdatedAt: readJsonObject(file)["receivedAt"] });
  } finally {
    await win.close();
  }
});
