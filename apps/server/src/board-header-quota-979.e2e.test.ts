import { afterAll, beforeAll, expect, it } from "vitest";
import { readSheetText, readTierTokens } from "./board-header-model-context-943-cases-test-fixture.ts";
import { countRedDots, readSheetLayout } from "./board-header-model-context-943-measure-test-fixture.ts";
import { DESKTOP, type HeaderLocale, type HeaderViewport } from "./board-header-model-context-943-test-fixture.ts";
import { readTextCollisions, readTextColor } from "./board-header-quota-979-measure-test-fixture.ts";
import { IPHONE_375, startQuotaBoard, type QuotaBoard979, type QuotaWindow979 } from "./board-header-quota-979-test-fixture.ts";
import type { ReportSpec } from "./session-self-reported-quota-test-fixture.ts";

// #979 验收测试（#972 对话额度 3/4）第 3 条第 1 点 + 第 2 条的页面部分：手工起的 Claude Code 对话（没打 orca.account、没配 quota_command），
// 转存文件按契约格式放进后台的 <stateDir>/claude-session-quota/，看板真打 GET /quota/agents/{agentId} 拿对话自报额度。
// - 电脑 1280×800 用鼠标 click 点页头圆圈（Popover）；手机 iPhone 375×812 开 hasTouch、用手指 tap（底部抽屉），中英文各一遍；
// - 375 宽下量详情抽屉：无横向溢出、文字不互相压住、额度那几行字不被裁；
// - 第 2 条页面：单报一条窗口时缺的那条显示「—」；5 小时已重置而 7 天 ≥ 80% 时 5 小时显示「已重置 · 待刷新」、7 天照常显示且小红点亮；
//   超过 staleAt 时照样显示旧百分比与重置时间、醒目标注「已过期 · 截至 …」，高用量不再标红、小红点不亮。
// 拨钟越过 staleAt 与去抖重拉见 board-header-quota-979.live.e2e.test.ts；接口层见 header-quota-979.integration.test.ts。
//
// iPhone 常见坑（dev-trial/prompts/iphone-pitfalls.md）逐条看：第 7 条（手指与鼠标不同）本文件全程 hasTouch + tap；第 1、4 条（输入框字号、
// 键盘）本单不碰输入框；第 3 条（安全区）、第 6 条（切后台）本单不改抽屉外壳与切回看板页面时的刷新，#943 已有测试守着；第 2、5、8 条与本单无关。
// 真机核对项（测试里测不了，判单时交负责人转对接在 iPhone 上看）：
//   1. iOS 系统字体（苹方）下 375pt 宽，「对话自报」徽标与「截至 … / 已过期 · 截至 …」一行是否完整显示、不折成两行挤住双窗口行；
//   2. 加到主屏幕的独立窗口里打开详情抽屉，额度一栏多出「截至」一行后抽屉底部是否仍贴底部横条、不被安全区盖住。

const TERMINALS = [
  { address: "s1", name: "self-report-dual" },
  { address: "s2", name: "self-report-5h-only" },
  { address: "s3", name: "self-report-7d-only" },
  { address: "s4", name: "self-report-5h-reset" },
  { address: "s5", name: "self-report-expired" },
];
const LABELS = {
  "zh-CN": { trigger: /上下文用量/u, title: "模型与用量" },
  en: { trigger: /context usage/iu, title: "Model & usage" },
} as const;
const DAYS_3 = 3 * 24 * 60;
const AGE_5M10S = 5 + 10 / 60;
const DUAL: ReportSpec = { ageMinutes: AGE_5M10S, fiveHour: { usedPct: 37, resetInMinutes: 120 }, sevenDay: { usedPct: 52, resetInMinutes: DAYS_3 } };
const EXPIRED: ReportSpec = { ageMinutes: 20 + 10 / 60, fiveHour: { usedPct: 30, resetInMinutes: 120 }, sevenDay: { usedPct: 85, resetInMinutes: DAYS_3 } };

interface Words {
  readonly quota: string;
  readonly badge: string;
  readonly fiveHour: RegExp;
  readonly sevenDay: RegExp;
  readonly asOf5m: RegExp;
  readonly expired20m: RegExp;
  readonly expiredAny: RegExp;
  readonly reset: RegExp;
}

const WORDS: Readonly<Record<HeaderLocale, Words>> = {
  "zh-CN": {
    quota: "账号额度", badge: "对话自报", fiveHour: /5\s*小时\s*37%/u, sevenDay: /7\s*天\s*52%/u, asOf5m: /截至\s*5\s*分钟前/u,
    expired20m: /已过期\s*·\s*截至\s*20\s*分钟前/u, expiredAny: /已过期/u, reset: /\d{1,2}:\d{2}\s*重置/gu,
  },
  en: {
    quota: "Account quota", badge: "Self-reported", fiveHour: /5h\s*37%/u, sevenDay: /7d\s*52%/u, asOf5m: /As\s+of\s+5m\s+ago/u,
    expired20m: /Expired\s*·\s*As\s+of\s+20m\s+ago/u, expiredAny: /Expired/u, reset: /Resets\s+(?:\d{2}\/\d{2}\s+)?\d{1,2}:\d{2}/gu,
  },
};
/** 额度一栏里的字（量「被裁掉」时只看这些）。 */
const QUOTA_TEXT_RE = /账号额度|对话自报|截至|已过期|小时|天|%|重置|Account quota|Self-reported|As of|Expired|5h|7d|Resets/u;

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

/** 按后台的钟放好这个 AI 的转存，开窗口、进它的对话页、点（手机 tap）圆圈，等详情里出现「对话自报」徽标，返回详情文字。 */
async function withDetails(
  vp: HeaderViewport, locale: HeaderLocale, address: string, spec: ReportSpec, body: (text: string, win: QuotaWindow979) => Promise<void>,
): Promise<void> {
  const win = await liveBoard().open(vp, locale);
  try {
    await liveBoard().report(address, spec);
    await win.openAgent(address);
    await win.press(win.trigger);
    await win.sheet.waitFor({ state: "visible" });
    await expect.poll(() => readSheetText(win.sheet), { message: `详情里出现「${WORDS[locale].badge}」徽标`, timeout: 8_000 }).toContain(WORDS[locale].badge);
    await body(await readSheetText(win.sheet), win);
  } finally {
    await win.close();
  }
}

/** 对话自报详情该有的字，缺哪条就报哪条（空数组 = 都有）。 */
function selfReportedMisses(text: string, locale: HeaderLocale): readonly string[] {
  const w = WORDS[locale];
  const checks: readonly (readonly [string, boolean])[] = [
    [`详情里有「${w.quota}」一栏`, text.includes(w.quota)],
    ["5 小时一条：37%", w.fiveHour.test(text)],
    ["7 天一条：52%", w.sevenDay.test(text)],
    ["两条窗口都带重置时间", (text.match(w.reset)?.length ?? 0) >= 2],
    ["截至时间（记录 5 分钟前收到）", w.asOf5m.test(text)],
    ["未超 staleAt，不标已过期", !w.expiredAny.test(text)],
    ["英文详情里没有汉字", locale === "zh-CN" || !/\p{Script=Han}/u.test(text)],
  ];
  return checks.filter(([, ok]) => !ok).map(([what]) => what);
}

const LOCALES: readonly HeaderLocale[] = ["zh-CN", "en"];

for (const locale of LOCALES) {
  it(`#979 第 3 条 电脑 1280×800 鼠标点开页头圆圈（${locale}）：清晰展示「${WORDS[locale].badge}」、5 小时 / 7 天两条额度、重置时间与「截至 …」`, async () => {
    await withDetails(DESKTOP, locale, "s1", DUAL, (text) => {
      expect(selfReportedMisses(text, locale), `详情文字：${text}`).toEqual([]);
      return Promise.resolve();
    });
  });

  it(`#979 第 3 条 手机 375×812 手指 tap 页头圆圈（${locale}）：同样清晰展示对话自报额度，375 宽下无横向溢出、文字不互相压住、额度几行字不被裁`, async () => {
    await withDetails(IPHONE_375, locale, "s1", DUAL, async (text, win) => {
      expect.soft(selfReportedMisses(text, locale), `详情文字：${text}`).toEqual([]);
      const layout = await readSheetLayout(win.sheet);
      expect.soft(layout.scrollWidth, "抽屉内没有横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
      expect.soft(layout.minLeft, "抽屉里的东西不伸出左边").toBeGreaterThanOrEqual(layout.box.left - 1);
      expect.soft(layout.maxRight, "抽屉里的东西不伸出右边").toBeLessThanOrEqual(layout.box.right + 1);
      const seen = await readTextCollisions(win.sheet);
      expect.soft(seen.docScrollWidth, "整页没有横向溢出").toBeLessThanOrEqual(seen.docClientWidth);
      expect.soft(seen.overlaps, "详情里没有两段字互相压住").toEqual([]);
      expect(seen.clipped.filter((t) => QUOTA_TEXT_RE.test(t)), "额度一栏的字没有被裁掉或省略").toEqual([]);
    });
  });
}

it("#979 第 2 条 电脑：单报 5 小时时 7 天显示「—」，单报 7 天时 5 小时显示「—」", async () => {
  await withDetails(DESKTOP, "zh-CN", "s2", { ...DUAL, sevenDay: "not_reported" }, (text) => {
    expect.soft(text, "只报 5 小时：5 小时 37%").toMatch(/5\s*小时\s*37%/u);
    expect(text, "只报 5 小时：7 天显示 —").toMatch(/7\s*天\s*—/u);
    return Promise.resolve();
  });
  await withDetails(DESKTOP, "zh-CN", "s3", { ...DUAL, fiveHour: "not_reported" }, (text) => {
    expect.soft(text, "只报 7 天：7 天 52%").toMatch(/7\s*天\s*52%/u);
    expect(text, "只报 7 天：5 小时显示 —").toMatch(/5\s*小时\s*—/u);
    return Promise.resolve();
  });
});

it("#979 第 2 条 电脑：记录 5 分钟前收到、5 小时已过重置时间而 7 天 85%：5 小时显示「已重置 · 待刷新」（不显示旧的 96%），7 天照常显示，页头小红点亮", async () => {
  const spec: ReportSpec = { ageMinutes: AGE_5M10S, fiveHour: { usedPct: 96, resetInMinutes: -1 }, sevenDay: { usedPct: 85, resetInMinutes: DAYS_3 } };
  await withDetails(DESKTOP, "zh-CN", "s4", spec, async (text, win) => {
    expect.soft(text, "5 小时显示「已重置 · 待刷新」").toMatch(/5\s*小时\s*已重置\s*·\s*待刷新/u);
    expect.soft(text, "已重置的 5 小时不再显示旧百分比 96%").not.toContain("96%");
    expect.soft(text, "7 天照常显示 85%").toMatch(/7\s*天\s*85%/u);
    const t = await readTierTokens(win.page);
    await expect.poll(() => countRedDots(win.trigger, [t.dangerSolid, t.dangerFg, t.errorFg]), { message: "页头圆圈旁的小红点亮着", timeout: 4_000 }).toBe(1);
  });
});

for (const locale of LOCALES) {
  it(`#979 第 2 条 电脑（${locale}）：记录 20 分钟前收到（超过 staleAt）：醒目标注「${locale === "en" ? "Expired · As of 20m ago" : "已过期 · 截至 20 分钟前"}」，照样显示旧百分比与重置时间，但 85% 不再标红、页头与详情里都没有小红点`, async () => {
    await withDetails(DESKTOP, locale, "s5", EXPIRED, async (text, win) => {
      const w = WORDS[locale];
      expect.soft(text, "已过期标注").toMatch(w.expired20m);
      expect.soft(text, "旧百分比 30% 照样显示").toContain("30%");
      expect.soft(text, "旧百分比 85% 照样显示").toContain("85%");
      expect.soft(text.match(w.reset)?.length ?? 0, "两条窗口照样带重置时间").toBeGreaterThanOrEqual(2);
      const t = await readTierTokens(win.page);
      const reds = [t.dangerSolid, t.dangerFg, t.errorFg];
      expect.soft(reds, "85% 那几个字不是高用量红色（弱化样式）").not.toContain(await readTextColor(win.sheet.getByText("85%", { exact: true }).first()));
      expect.soft(await countRedDots(win.sheet.locator(":scope > *").first(), reds), "详情里没有高用量小红点").toBe(0);
      expect(await countRedDots(win.trigger, reds), "页头圆圈旁没有小红点").toBe(0);
    });
  });
}
