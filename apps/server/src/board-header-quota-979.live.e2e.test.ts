import { afterAll, beforeAll, expect, it } from "vitest";
import { readSheetText, readTierTokens } from "./board-header-model-context-943-cases-test-fixture.ts";
import { countRedDots, readTriggerPaint } from "./board-header-model-context-943-measure-test-fixture.ts";
import { DESKTOP, claudeReply, type HeaderLocale, type HeaderViewport } from "./board-header-model-context-943-test-fixture.ts";
import { IPHONE_375, startQuotaBoard, type QuotaBoard979, type QuotaWindow979 } from "./board-header-quota-979-test-fixture.ts";
import type { ReportSpec } from "./session-self-reported-quota-test-fixture.ts";

// #979 验收测试（#972 对话额度 3/4）第 3 条第 2、3 点：看板本地时钟实时判过期、打开详情与对话遥测更新时去抖重拉。
// 夹具同 board-header-quota-979.e2e.test.ts（真后台读真转存文件，浏览器里不拦额度请求）。
// - 拨钟：记录 14 分 10 秒前收到（默认过期 900 秒，staleAt 还差 50 秒），页面装 Playwright 时钟，详情开着、页头 7 天 85% 小红点亮着；
//   之后把额度请求一律断掉（只能靠看板自己按 staleAt 本地重算），后台与浏览器一起往前拨 75 秒，页面不刷新：
//   详情自动换成「已过期 · 截至 …」、旧百分比还在，页头小红点消失。电脑中文、手机 375 英文各一遍。
// - 重拉：先让看板读到一次额度，再改写转存文件；打开详情（手机 tap）或对话记录追加一条新回复（后台推对话遥测更新）之后，
//   看板自己再问一次额度并显示改写后的数。

const TERMINALS = [
  { address: "k1", name: "clock-desktop" },
  { address: "k2", name: "clock-phone" },
  { address: "r1", name: "refetch-on-open" },
  { address: "r2", name: "refetch-on-telemetry" },
];
const LABELS = {
  "zh-CN": { trigger: /上下文用量/u, title: "模型与用量" },
  en: { trigger: /context usage/iu, title: "Model & usage" },
} as const;
const DAYS_3 = 3 * 24 * 60;
const NEAR_STALE: ReportSpec = { ageMinutes: 14 + 10 / 60, fiveHour: { usedPct: 30, resetInMinutes: 120 }, sevenDay: { usedPct: 85, resetInMinutes: DAYS_3 } };
const fiveHourAt = (usedPct: number): ReportSpec => ({ ageMinutes: 0.2, fiveHour: { usedPct, resetInMinutes: 120 }, sevenDay: { usedPct: 52, resetInMinutes: DAYS_3 } });

let board: QuotaBoard979 | null = null;

beforeAll(async () => {
  board = await startQuotaBoard(TERMINALS, LABELS);
});

afterAll(async () => {
  await board?.close();
});

function liveBoard(): QuotaBoard979 {
  if (board === null) throw new Error("#979 quota board was not started");
  return board;
}

/** 详情开着就读它的字；不开着（例如页面重连后收起了）就再点开一次再读。 */
async function sheetTextNow(win: QuotaWindow979): Promise<string> {
  if (!(await win.sheet.isVisible())) await win.press(win.trigger);
  return readSheetText(win.sheet);
}

async function redsOf(win: QuotaWindow979): Promise<readonly string[]> {
  const t = await readTierTokens(win.page);
  return [t.dangerSolid, t.dangerFg, t.errorFg];
}

/** 进这个 AI 的对话页，等看板第一次问完它的额度（拿到 200）。 */
async function openAndFirstQuota(win: QuotaWindow979, address: string): Promise<void> {
  const answered = win.page.waitForResponse((res) => decodeURIComponent(res.url()).includes(`/quota/agents/m1:${address}`) && res.status() === 200, { timeout: 8_000 });
  await win.openAgent(address);
  await answered;
}

interface ClockCase {
  readonly label: string;
  readonly vp: HeaderViewport;
  readonly locale: HeaderLocale;
  readonly address: string;
  readonly asOf: RegExp;
  readonly expired: RegExp;
}

const CLOCK_CASES: readonly ClockCase[] = [
  { label: "电脑 1280×800 中文（鼠标）", vp: DESKTOP, locale: "zh-CN", address: "k1", asOf: /截至\s*1[45]\s*分钟前/u, expired: /已过期\s*·\s*截至\s*1[56]\s*分钟前/u },
  { label: "手机 375×812 英文（手指 tap）", vp: IPHONE_375, locale: "en", address: "k2", asOf: /As\s+of\s+1[45]m\s+ago/u, expired: /Expired\s*·\s*As\s+of\s+1[56]m\s+ago/u },
];

for (const c of CLOCK_CASES) {
  it(`#979 第 3 条 ${c.label}：页面不刷新、拨钟越过 staleAt 后（额度请求已断，只能本地重算）自动切成「已过期 · 截至 …」，页头小红点消失`, async () => {
    const win = await liveBoard().open(c.vp, c.locale, { clock: true });
    try {
      await liveBoard().report(c.address, NEAR_STALE);
      await openAndFirstQuota(win, c.address);
      await win.press(win.trigger);
      await win.sheet.waitFor({ state: "visible" });
      await expect.poll(() => sheetTextNow(win), { message: "越过 staleAt 之前显示「截至 14 分钟前」", timeout: 8_000 }).toMatch(c.asOf);
      expect.soft(await sheetTextNow(win), "越过 staleAt 之前不标已过期").not.toMatch(/已过期|Expired/u);
      const reds = await redsOf(win);
      await expect.poll(() => countRedDots(win.triggerBehindSheet, reds), { message: "越过 staleAt 之前：7 天 85% 让页头小红点亮着", timeout: 4_000 }).toBe(1);
      await win.page.evaluate("window.__quota979NoReload = true");
      await win.cutQuota();
      await liveBoard().advance(win, 75_000);
      await expect.poll(() => sheetTextNow(win), { message: "越过 staleAt 之后自动换成「已过期 · 截至 …」", timeout: 8_000 }).toMatch(c.expired);
      expect.soft(await sheetTextNow(win), "已过期后旧的 7 天 85% 照样显示").toContain("85%");
      await expect.poll(() => countRedDots(win.triggerBehindSheet, reds), { message: "越过 staleAt 之后页头小红点消失", timeout: 4_000 }).toBe(0);
      expect(await win.page.evaluate("window.__quota979NoReload === true"), "整个过程页面没有刷新").toBe(true);
    } finally {
      await win.close();
    }
  });
}

it("#979 第 3 条 手机 375×812 手指 tap 打开「模型与用量」详情时去抖重拉一次额度，拿到最新转存（5 小时 30% → 45%）", async () => {
  const win = await liveBoard().open(IPHONE_375, "zh-CN");
  try {
    await liveBoard().report("r1", fiveHourAt(30));
    await openAndFirstQuota(win, "r1");
    await win.page.waitForTimeout(1_500);
    await liveBoard().report("r1", fiveHourAt(45));
    const asked = win.quotaAsks("r1");
    await win.press(win.trigger);
    await win.sheet.waitFor({ state: "visible" });
    await expect.poll(() => readSheetText(win.sheet), { message: "打开详情后显示改写后的 5 小时 45%", timeout: 6_000 }).toMatch(/5\s*小时\s*45%/u);
    expect(win.quotaAsks("r1"), "打开详情后看板又问了一次额度").toBeGreaterThan(asked);
  } finally {
    await win.close();
  }
});

it("#979 第 3 条 电脑：详情开着时对话记录追加新回复（后台推对话遥测更新），看板去抖重拉额度并显示最新转存（5 小时 30% → 60%）", async () => {
  const win = await liveBoard().open(DESKTOP, "zh-CN");
  try {
    await liveBoard().report("r2", fiveHourAt(30));
    await openAndFirstQuota(win, "r2");
    await win.press(win.trigger);
    await win.sheet.waitFor({ state: "visible" });
    await expect.poll(() => readSheetText(win.sheet), { message: "先显示 5 小时 30%", timeout: 8_000 }).toMatch(/5\s*小时\s*30%/u);
    await win.page.waitForTimeout(1_500);
    await liveBoard().report("r2", fiveHourAt(60));
    const asked = win.quotaAsks("r2");
    liveBoard().append("r2", claudeReply(3, "claude-opus-5-5", 480_000, "Quota checked again.", "high"));
    await expect.poll(async () => (await readTriggerPaint(win.trigger)).visibleText, { message: "对话遥测更新到了看板（圆圈 24% → 48%）", timeout: 8_000 }).toContain("48%");
    await expect.poll(() => readSheetText(win.sheet), { message: "遥测更新后显示改写后的 5 小时 60%", timeout: 8_000 }).toMatch(/5\s*小时\s*60%/u);
    expect(win.quotaAsks("r2"), "遥测更新后看板又问了一次额度").toBeGreaterThan(asked);
  } finally {
    await win.close();
  }
});
