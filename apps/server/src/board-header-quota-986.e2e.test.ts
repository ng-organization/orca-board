import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { findQuotaLeakViolations, parseJson } from "@orca-board/contract";
import { formatManagedStatuslineCommand, parseClaudeStatuslineWrapper } from "@orca-board/host-runtime";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { readSheetText } from "./board-header-model-context-943-cases-test-fixture.ts";
import { readSheetLayout } from "./board-header-model-context-943-measure-test-fixture.ts";
import { DESKTOP, type HeaderLocale } from "./board-header-model-context-943-test-fixture.ts";
import { SIM_EMAIL, SIM_HOME_PATH, type RateLimits986 } from "./board-header-quota-986-claude-test-fixture.ts";
import {
  byteView, expectedRecord, pidIndexFileOf, ratesOf, readJsonObject, readJsonOrNull, readQuotaTree, recordFileOf,
} from "./board-header-quota-986-dump-test-fixture.ts";
import { readBottomGap, readInputFontSizes, setSafeBottom } from "./board-header-quota-986-phone-test-fixture.ts";
import { startQuotaWorld986, type QuotaWorld986, type Window986 } from "./board-header-quota-986-test-fixture.ts";
import { readTextCollisions } from "./board-header-quota-979-measure-test-fixture.ts";
import { IPHONE_375 } from "./board-header-quota-979-test-fixture.ts";

// #986 验收测试（#972 对话额度 4/4）第 1 条：假 Claude Code → 真包装脚本 → 真转存 / by-pid → 真后台 → 真看板页头，整条链路不拆开。
// - 隔离世界：临时 ORCA_HOME、模拟家目录（其下 .claude 代表本机 ~/.claude，空的）、~/.claude 以外的账号目录（假 Claude 的 CLAUDE_CONFIG_DIR，
//   复现 cswap run）、托管安装布局里的 current/bin/node 与 current/app/.../bridge.ts；包装脚本由真实 installClaudeStatusline 装上。
// - 后台定位不到这些对话（sessions/<pid>.json 在账号目录里），额度只能靠桥接脚本写下的 by-pid 索引对上。
// - 电脑 1280×800 用鼠标 click（Popover）；手机 375×812 开 hasTouch、手指 tap（底部抽屉），中英文各一遍。
// iPhone 常见坑（dev-trial/prompts/iphone-pitfalls.md）：第 7 条（手指与鼠标不同）手机全程 hasTouch + tap；第 1 条量页面上可输入元素字号 ≥16px；
// 第 3 条注入底部安全区，量抽屉底下只让一层；第 2、4、5、6、8 条本单不碰（不改输入框、键盘、选区、切回看板页面与状态栏颜色），#943/#979 已有测试守着。
// 真机核对项（测试里测不了，判单时交负责人转对接在 iPhone 上看）：苹方字体下「对话自报」徽标与「截至 …」一行不折行挤住双窗口行。
// 埋错 #2 与 refreshInterval 越过过期阈值见 board-header-quota-986.faults.e2e.test.ts；打包产物里的桥接见 tools/release/packaging/staged-tree.bridge-runtime.e2e.test.ts。

const SID = {
  d1: "0195c8b4-0986-7000-8000-0000000000d1", p1: "0195c8b4-0986-7000-8000-0000000000a1",
  u1: "0195c8b4-0986-7000-8000-0000000000b1", c1: "0195c8b4-0986-7000-8000-0000000000c1", c2: "0195c8b4-0986-7000-8000-0000000000c2",
} as const;
const SEATS = [
  { address: "d1", name: "cswap-desktop", sessionId: SID.d1 },
  { address: "p1", name: "cswap-phone", sessionId: SID.p1 },
  { address: "u1", name: "manual-unfed", sessionId: SID.u1 },
  { address: "c1", name: "cswap-clear", sessionId: SID.c1 },
];
const LABELS = {
  "zh-CN": { trigger: /上下文用量/u, title: "模型与用量" },
  en: { trigger: /context usage/iu, title: "Model & usage" },
} as const;
const WORDS = {
  "zh-CN": { quota: "账号额度", badge: "对话自报", five: (p: number) => new RegExp(`5\\s*小时\\s*${String(p)}%`, "u"), seven: (p: number) => new RegExp(`7\\s*天\\s*${String(p)}%`, "u"), asOf: /截至(?:刚刚|\s*1\s*分钟前)/u, expired: /已过期/u, reset: /\d{1,2}:\d{2}\s*重置/gu },
  en: { quota: "Account quota", badge: "Self-reported", five: (p: number) => new RegExp(`5h\\s*${String(p)}%`, "u"), seven: (p: number) => new RegExp(`7d\\s*${String(p)}%`, "u"), asOf: /As\s+of\s+(?:just\s+now|1m\s+ago)/u, expired: /Expired/u, reset: /Resets\s+(?:\d{2}\/\d{2}\s+)?\d{1,2}:\d{2}/gu },
} as const;
const SAFE_BOTTOM_PX = 34;

let liveWorld: QuotaWorld986 | null = null;
beforeAll(async () => { liveWorld = await startQuotaWorld986(SEATS, LABELS, "[quota]\nsession_self_reported_stale_seconds = 60\n"); });
afterAll(async () => { await liveWorld?.close(); });

function world(): QuotaWorld986 {
  if (liveWorld === null) throw new Error("#986 world was not started");
  return liveWorld;
}

/** 对话自报详情该有的字，缺哪条就报哪条（空数组 = 都有）。 */
function selfReportedMisses(text: string, locale: HeaderLocale, rates: RateLimits986): readonly string[] {
  const w = WORDS[locale];
  const checks: readonly (readonly [string, boolean])[] = [
    [`「${w.quota}」一栏`, text.includes(w.quota)], [`来源徽标「${w.badge}」`, text.includes(w.badge)],
    [`5 小时 ${String(rates.fivePct)}%`, w.five(rates.fivePct).test(text)], [`7 天 ${String(rates.sevenPct)}%`, w.seven(rates.sevenPct).test(text)],
    ["两条窗口都带重置时间", (text.match(w.reset)?.length ?? 0) >= 2], ["「截至」时间（刚收到）", w.asOf.test(text)],
    ["未过期不标已过期", !w.expired.test(text)], ["英文详情里没有汉字", locale === "zh-CN" || !/\p{Script=Han}/u.test(text)],
  ];
  return checks.filter(([, ok]) => !ok).map(([what]) => what);
}

/** 开这个终端的对话页、点（手机 tap）页头圆圈，等详情弹出。 */
async function openDetails(win: Window986, address: string): Promise<void> {
  await win.openAgent(address);
  await win.press(win.trigger);
  await win.sheet.waitFor({ state: "visible" });
}

const AgentQuotaSchema = z.looseObject({ status: z.string(), source: z.string().nullable().optional(), dataUpdatedAt: z.string().nullable(), stale: z.boolean() });
async function apiQuota(address: string): Promise<z.infer<typeof AgentQuotaSchema>> {
  const reply = await world().quota(address);
  expect(reply.status, reply.text).toBe(200);
  return parseJson(reply.text, AgentQuotaSchema);
}

it("#986 第 1 条 隔离安装：真 installClaudeStatusline 把包装脚本装进临时 ORCA_HOME，账号目录 settings.json 只换 statusLine.command（padding / refreshInterval / 其余字段原样），包装脚本与后台共用一个状态目录，本机 ~/.claude 替身没被碰", () => {
  const c = world().claude;
  expect(c.install, "安装结果").toEqual({ status: "pass", code: "installed", changed: true });
  expect.soft(readJsonObject(c.settingsFile), "settings.json 只换了 command").toEqual({
    ...c.settingsBefore, statusLine: { type: "command", command: formatManagedStatuslineCommand(c.wrapperFile), padding: 1, refreshInterval: 2 },
  });
  expect.soft(c.wrapperFile.startsWith(`${c.orcaHome}/`), "包装脚本在临时 ORCA_HOME 里").toBe(true);
  expect.soft(statSync(c.wrapperFile).mode & 0o777, "包装脚本权限 0700").toBe(0o700);
  const embedded = parseClaudeStatuslineWrapper(readFileSync(c.wrapperFile, "utf8"));
  expect.soft(embedded.prevCmd, "包装脚本内嵌原命令兜底").toBe(c.ownerCommand);
  expect.soft(embedded.stateDir, "包装脚本内嵌的状态目录 = 后台实际状态目录").toBe(world().server.config.paths.stateDir);
  expect(readdirSync(c.ownerClaudeDir), "本机 ~/.claude 替身里什么都没写").toEqual([]);
});

it("#986 第 1 条 电脑 1280×800 鼠标：CLAUDE_CONFIG_DIR 指向 ~/.claude 以外的假 Claude 喂状态栏 → 原状态栏逐字节无损，转存与 by-pid 只留白名单，页头「账号额度」显示对话自报、5 小时 / 7 天、重置时间与「截至」", async () => {
  const w = world();
  const seat = w.seat("d1");
  const rates = ratesOf(23, 41);
  const before = Date.now();
  const viaWrapper = await w.feed("d1", SID.d1, rates);
  const after = Date.now();
  const direct = await w.feed("d1", SID.d1, rates, w.claude.ownerCommand);
  expect.soft(direct.code, "对照：原命令退出码 3、有 stdout 与 stderr").toBe(3);
  expect(byteView(viaWrapper), "包装后的状态栏输出与原命令逐字节一致（stdout / stderr / 退出码）").toEqual(byteView(direct));
  expect.soft(existsSync(join(w.claude.accountDir, "sessions", `${String(seat.claude.pid)}.json`)), "假 Claude 的 sessions/<pid>.json 在账号目录里").toBe(true);
  expect.soft(existsSync(join(w.claude.ownerClaudeDir, "sessions")), "本机 ~/.claude 替身里没有它（后台定位不到）").toBe(false);
  const record = readJsonObject(recordFileOf(w.claude.stateDir, SID.d1));
  const receivedMs = Date.parse(String(record["receivedAt"]));
  expect.soft(receivedMs >= before - 1_000 && receivedMs <= after + 1_000, `receivedAt 是这次喂入的时间：${String(record["receivedAt"])}`).toBe(true);
  expect(record, "转存只留白名单五个字段").toEqual(expectedRecord(SID.d1, rates, String(record["receivedAt"])));
  const index = readJsonObject(pidIndexFileOf(w.claude.stateDir, seat.claude.pid));
  expect(Object.keys(index).sort(), "by-pid 索引严格五字段").toEqual(["pid", "procStartTicks", "schemaVersion", "sessionId", "updatedAt"]);
  expect(index, "by-pid 以假 Claude 进程号为准、指向这次的 session_id").toMatchObject({ schemaVersion: 1, pid: seat.claude.pid, sessionId: SID.d1 });
  const win = await w.open(DESKTOP, "zh-CN");
  try {
    await openDetails(win, "d1");
    await expect.poll(() => readSheetText(win.sheet), { message: "详情里出现「对话自报」", timeout: 8_000 }).toContain("对话自报");
    const text = await readSheetText(win.sheet);
    expect(selfReportedMisses(text, "zh-CN", rates), `详情文字：${text}`).toEqual([]);
  } finally {
    await win.close();
  }
});

for (const [locale, rates] of [["zh-CN", [37, 52]], ["en", [44, 63]]] as const) {
  it(`#986 第 1 条 手机 375×812 手指 tap（${locale}）：同一条链路喂进来的额度在底部抽屉里清晰展示，375 宽不溢出、字不互相压住；页面输入框字号 ≥16px；注入 ${String(SAFE_BOTTOM_PX)}px 底部安全区只让一层`, async () => {
    const w = world();
    const r = ratesOf(rates[0], rates[1]);
    await w.feed("p1", SID.p1, r);
    const win = await w.open(IPHONE_375, locale);
    try {
      await openDetails(win, "p1");
      await expect.poll(() => readSheetText(win.sheet), { message: `详情里出现「${WORDS[locale].badge}」`, timeout: 8_000 }).toContain(WORDS[locale].badge);
      const text = await readSheetText(win.sheet);
      expect.soft(selfReportedMisses(text, locale, r), `详情文字：${text}`).toEqual([]);
      const layout = await readSheetLayout(win.sheet);
      expect.soft(layout.scrollWidth, "抽屉内没有横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
      const seen = await readTextCollisions(win.sheet);
      expect.soft(seen.docScrollWidth, "整页没有横向溢出").toBeLessThanOrEqual(seen.docClientWidth);
      expect.soft(seen.overlaps, "详情里没有两段字互相压住").toEqual([]);
      const inputs = await readInputFontSizes(win.page);
      expect.soft(inputs.length, "坑 1：页面上量到了能打字的元素（对话输入框）").toBeGreaterThan(0);
      expect.soft(inputs.filter((i) => i.px < 16), "坑 1：页面上能打字的元素字号都 ≥16px").toEqual([]);
      await setSafeBottom(win.page, SAFE_BOTTOM_PX);
      const gap = await readBottomGap(win.sheet);
      expect.soft(gap, "坑 3：抽屉最后一行字离屏幕底至少让出安全区").toBeGreaterThanOrEqual(SAFE_BOTTOM_PX);
      expect(gap, "坑 3：安全区只让一层（没有叠出两层空白）").toBeLessThan(2 * SAFE_BOTTOM_PX);
    } finally {
      await win.close();
    }
  });
}

it("#986 第 1 条 电脑：同一后台里没喂过状态栏的手工 Claude 对话照旧显示「—」（没有对话自报徽标、接口 unidentified）", async () => {
  const w = world();
  const win = await w.open(DESKTOP, "zh-CN");
  try {
    await openDetails(win, "u1");
    await expect.poll(() => readSheetText(win.sheet), { message: "账号额度一栏显示 —", timeout: 8_000 }).toMatch(/账号额度\s*—/u);
    expect.soft(await readSheetText(win.sheet), "没有对话自报徽标").not.toContain("对话自报");
  } finally {
    await win.close();
  }
  expect.soft(readJsonOrNull(pidIndexFileOf(w.claude.stateDir, w.seat("u1").claude.pid)), "没喂过就没有 by-pid 索引").toBeNull();
  expect(await apiQuota("u1"), "接口照旧 unidentified").toMatchObject({ status: "unidentified", source: null, dataUpdatedAt: null });
});

it("#986 第 1 条 /clear（同一个 Claude 进程换新 session_id）：首轮带出旧快照时沿用旧 receivedAt，by-pid 跟随新会话；额度变了之后看板页头跟着显示新对话的额度", async () => {
  const w = world();
  const pid = w.seat("c1").claude.pid;
  const q1 = ratesOf(17, 29);
  await w.feed("c1", SID.c1, q1);
  const recordA = readJsonObject(recordFileOf(w.claude.stateDir, SID.c1));
  const win = await w.open(DESKTOP, "zh-CN");
  try {
    await openDetails(win, "c1");
    await expect.poll(() => readSheetText(win.sheet), { message: "先显示旧对话 5 小时 17%", timeout: 8_000 }).toMatch(WORDS["zh-CN"].five(17));
    await w.seat("c1").claude.useSession(SID.c2);
    await w.feed("c1", SID.c2, q1);
    expect.soft(readJsonObject(pidIndexFileOf(w.claude.stateDir, pid))["sessionId"], "/clear 后首轮：by-pid 已指向新会话").toBe(SID.c2);
    expect.soft(readJsonObject(recordFileOf(w.claude.stateDir, SID.c2)), "/clear 后首轮额度没变：新会话沿用旧 receivedAt").toEqual(expectedRecord(SID.c2, q1, String(recordA["receivedAt"])));
    const q2 = ratesOf(64, 33);
    await w.feed("c1", SID.c2, q2);
    const recordB = readJsonObject(recordFileOf(w.claude.stateDir, SID.c2));
    expect.soft(Date.parse(String(recordB["receivedAt"])), "额度真变了才刷新 receivedAt").toBeGreaterThan(Date.parse(String(recordA["receivedAt"])));
    expect.soft(readJsonObject(recordFileOf(w.claude.stateDir, SID.c1)), "旧会话的转存原样不动").toEqual(recordA);
    expect(readJsonObject(pidIndexFileOf(w.claude.stateDir, pid))["sessionId"], "by-pid 仍指向新会话").toBe(SID.c2);
    await expect.poll(async () => { await win.reopenDetails(); return readSheetText(win.sheet); }, { message: "看板页头跟着显示新对话 5 小时 64% / 7 天 33%", timeout: 10_000 }).toMatch(WORDS["zh-CN"].five(64));
    expect.soft(selfReportedMisses(await readSheetText(win.sheet), "zh-CN", q2), "新对话额度整栏").toEqual([]);
    expect((await apiQuota("c1")).dataUpdatedAt, "接口「截至」= 新会话的 receivedAt").toBe(recordB["receivedAt"]);
  } finally {
    await win.close();
  }
});

it("#986 第 1 条 防泄露全链路门禁：喂进去的模拟邮箱与家目录路径，不出现在任何落盘转存、by-pid 索引与 GET /quota/agents/{agentId} 响应里", async () => {
  const w = world();
  const homes = [w.claude.home, w.claude.accountDir, SIM_HOME_PATH];
  await w.feed("d1", SID.d1, ratesOf(58, 71));
  const tree = readQuotaTree(w.claude.stateDir);
  expect.soft(tree.has(`${SID.d1}.json`), "这次喂入真写下了转存").toBe(true);
  expect.soft(tree.has(`by-pid/${String(w.seat("d1").claude.pid)}.json`), "这次喂入真写下了 by-pid 索引").toBe(true);
  const offenders = (text: string): readonly unknown[] => [
    ...findQuotaLeakViolations(text, homes), ...[SIM_EMAIL, "sim-owner-986", w.claude.root, "transcript", "Opus 5.5", "total_cost_usd"].filter((s) => text.includes(s)),
  ];
  for (const [name, text] of tree) expect.soft(offenders(text), `落盘文件 ${name}`).toEqual([]);
  for (const seat of SEATS) {
    const reply = await w.quota(seat.address);
    expect.soft(reply.status, `接口 ${seat.address}`).toBe(200);
    expect.soft(offenders(reply.text), `接口 ${seat.address} 响应体`).toEqual([]);
  }
  expect(offenders([...tree.values()].join("\n")), "全部落盘文件合起来").toEqual([]);
});
