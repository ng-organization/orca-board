import { expect, it } from "vitest";
import { resolveLocalMachineDisplayName } from "./adapters/config.ts";
import { agyRounds } from "./agy-transcript-test-fixture.ts";
import {
  countRedDots, readHeaderLayout, readSheetLayout, readSheetText, readSubtitle, readTextCollisions, readTextColor, readTierTokens, readTriggerPaint,
  readTypableFonts, tierOf, type HeaderLayout, type SheetLayout,
} from "./board-header-measure-test-fixture.ts";
import {
  DESKTOP, IPHONE_375, PHONE, agyAccountQuota, claudeReply, useHeaderBoard, type HeaderLocale, type HeaderTerminal, type HeaderViewport,
  type HeaderWindow, type WindowOptions,
} from "./board-header-page-test-fixture.ts";
import { dispatchVisibility, readAlarmBars, setSafeAreaInsets, watchAlarmBars } from "./board-quota-measure-test-fixture.ts";
import { compactLine, ownerLine } from "./conversation-header-test-fixture.ts";
import type { ReportSpec } from "./session-self-reported-quota-test-fixture.ts";

// 对话页头的上下文圆圈与「模型与用量」详情：只留真要浏览器才看得出来的路径，字样、分档、各种状态由看板单测守
// （apps/board/src/conversation/header/ 与 session/use-agent-quota.test.tsx）。整份只起一次后台、共用一个浏览器。
// 电脑 1280×800 用鼠标点；手机开 hasTouch、用手指 tap。样例 main 用真实内容：中文不加空格的加粗、全角标点、中英混排、长角色名、长模型名、
// 5 小时与 7 天双窗口。
//
// iPhone 常见坑（dev-trial/prompts/iphone-pitfalls.md）：第 1 条（字号）、第 3 条（安全区）、第 6 条（切后台）、第 7 条（手指）下面都测；
// 第 2、8 条（主屏幕独立窗口、状态栏）只能真机看；第 4、5 条（键盘、选字）不涉及：详情里没有输入框，也不用选字。
// 真机核对项（测试里测不了，判单时交负责人转对接在 iPhone 上看）：
//   1. 加到主屏幕的独立窗口里，页头顶部不压状态栏；「模型与用量」抽屉贴底部横条的安全区刚好（不被横条压住、底下不空一大块），
//      对话自报额度多出「截至」一行时也一样；
//   2. 圆圈里两位数百分比与「100%」跟圆环之间的字距观感（不贴环、不溢出）；
//   3. iOS 系统字体（苹方）下 375pt 宽，「对话自报」徽标与「截至 … / 已过期 · 截至 …」一行完整显示、不折成两行挤住双窗口行；
//   4. 真手指点一次圆圈就打开抽屉（没有悬停态卡住、不误触旁边的「⋯」菜单）。

const LONG_ROLE = "跨团队发布协调与回滚值守总负责人";
const MIXED_REPLY = [
  "**结论。**后文：构建失败是因为 `pnpm install` 没装上 playwright-core 1.65.1，已改 CI 缓存键；全角标点「」、（）、！？与 English words 混排都照常显示。",
  "并在 Safari 私密模式、Chrome 132 与 Firefox 134 上逐个验证；遇到 HTTP 429 时读 Retry-After 头，没有就按默认值退避。",
  "**注意。**这段话故意不加空格地把中文和English连在一起，也夹着破折号——以及……省略号。",
].join("");
const OPUS = "claude-opus-5-5";
const AGY_OPUS = "claude-opus-5-5-high";
const talk = (model: string, usedTokens: number, effort: string) =>
  [ownerLine(1, "帮我看下 CI 为什么挂了？顺便确认 iPhone 15 Pro（iOS 18.2）上页头有没有被挤爆。"), claudeReply(2, model, usedTokens, MIXED_REPLY, effort)];

const TERMINALS: readonly HeaderTerminal[] = [
  { address: "main", name: "release-coordinator", app: "claude-code", labels: { role: LONG_ROLE }, records: talk("claude-sonnet-5-5", 237_000, "max") },
  { address: "warn", name: "release-lead", app: "claude-code", labels: { role: "lead" }, records: talk(OPUS, 780_000, "xhigh") },
  { address: "crit", name: "release-reviewer", app: "claude-code", labels: { role: "reviewer" }, records: talk(OPUS, 930_000, "high") },
  { address: "compact", name: "compact-reviewer", app: "claude-code", labels: { role: "reviewer" }, records: talk(OPUS, 930_000, "high") },
  { address: "gray", name: "agy-plain", app: "agy", labels: { role: "worker" }, records: [
    { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>跑一遍布局检查</USER_REQUEST>" },
    { step_index: 1, type: "PLANNER_RESPONSE", content: MIXED_REPLY },
  ] },
  { address: "agy", name: "agy-opus-worker", app: "agy", labels: { role: "worker", "orca.managed": "1", "orca.model": AGY_OPUS },
    records: agyRounds(AGY_OPUS, [{ input: 16_815, cacheRead: 0, output: 637 }], { input: 5_388, cacheRead: 444_612, output: 560 }) },
];

const DAYS_3 = 3 * 24 * 60;
const reported = (ageMinutes: number, fiveHourPct: number, sevenDayPct: number): ReportSpec =>
  ({ ageMinutes, fiveHour: { usedPct: fiveHourPct, resetInMinutes: 120 }, sevenDay: { usedPct: sevenDayPct, resetInMinutes: DAYS_3 } });
/** 5 分 10 秒前收到，7 天 85%：没过期，亮小红点。 */
const FRESH_HIGH = reported(5 + 10 / 60, 37, 85);

const liveBoard = useHeaderBoard(TERMINALS);

async function withWindow(vp: HeaderViewport, locale: HeaderLocale, options: WindowOptions, body: (win: HeaderWindow) => Promise<void>): Promise<void> {
  const win = await liveBoard().open(vp, locale, options);
  try {
    await body(win);
  } finally {
    await win.close();
  }
}

async function waitRing(win: HeaderWindow, text: string): Promise<void> {
  await expect.poll(async () => (await readTriggerPaint(win.trigger)).visibleText, { message: "圆圈里不用悬停就看得到的字", timeout: 8_000 }).toContain(text);
}

async function waitSheet(win: HeaderWindow, text: RegExp): Promise<void> {
  await expect.poll(() => readSheetText(win.sheet), { message: `详情里出现 ${String(text)}`, timeout: 8_000 }).toMatch(text);
}

async function openSheet(win: HeaderWindow): Promise<void> {
  await win.press(win.trigger);
  await win.sheet.waitFor({ state: "visible" });
}

async function redsOf(win: HeaderWindow): Promise<readonly string[]> {
  const t = await readTierTokens(win.page);
  return [t.dangerSolid, t.dangerFg, t.errorFg];
}

async function waitDots(win: HeaderWindow, count: number): Promise<void> {
  const reds = await redsOf(win);
  await expect.poll(() => countRedDots(win.triggerBehindSheet, reds), { message: `圆圈旁的小红点应有 ${String(count)} 个`, timeout: 4_000 }).toBe(count);
}

/** 等这个窗口不再问额度，返回到目前为止问了几次。看板重拉前去抖 250 毫秒，隔 400 毫秒读两次一样才算停。 */
async function settledAsks(win: HeaderWindow, address: string): Promise<number> {
  let last = -1;
  await expect.poll(() => {
    const previous = last;
    last = win.quotaAsks(address);
    return last === previous;
  }, { message: `${address} 的额度请求停下来`, interval: 400, timeout: 8_000 }).toBe(true);
  return last;
}

async function waitMoreAsks(win: HeaderWindow, address: string, asked: number, why: string): Promise<void> {
  await expect.poll(() => win.quotaAsks(address), { message: why, timeout: 4_000 }).toBeGreaterThan(asked);
}

/** 量页面上能打字的控件：先得量到，再看字号（小于 16px 时 iOS 一点就整页放大）。 */
async function expectTypableFonts(win: HeaderWindow, when: string): Promise<void> {
  const fonts = await readTypableFonts(win.page);
  expect.soft(fonts.length, `${when}：至少量到一个输入控件`).toBeGreaterThan(0);
  expect.soft(fonts.filter((c) => c.fontSize < 16), `${when}：没有字号 < 16px 的输入控件`).toEqual([]);
}

// ───────── 电脑 ─────────
async function expectRingInPlace(win: HeaderWindow): Promise<void> {
  const [paint, layout] = [await readTriggerPaint(win.trigger), await readHeaderLayout(win, [])];
  expect.soft(paint.textInside, "百分比文字整个在圆圈按钮框内").toBe(true);
  expect.soft(paint.minOpacity, "百分比文字不透明（不是悬停才显示）").toBeGreaterThanOrEqual(0.5);
  const gap = layout.menu.left - layout.trigger.right;
  expect.soft(gap, "圆圈在「⋯」左边").toBeGreaterThanOrEqual(-0.5);
  expect.soft(gap, "圆圈紧挨着「⋯」").toBeLessThanOrEqual(16);
  const middle = (box: { readonly top: number; readonly bottom: number }): number => (box.top + box.bottom) / 2;
  expect.soft(Math.abs(middle(layout.trigger) - middle(layout.menu)), "圆圈与「⋯」垂直居中对齐").toBeLessThanOrEqual(2);
  expect.soft(layout.trigger.left, "圆圈在页头右半边").toBeGreaterThan(layout.docClient / 2);
}

it("电脑 1280×800 鼠标点：副标题、常驻圆圈与小红点就位，详情锚在圆圈下方，按 Esc 或点外面都能关", async () => {
  await withWindow(DESKTOP, "zh-CN", {}, async (win) => {
    await liveBoard().report("main", FRESH_HIGH);
    await win.openAgent("main");
    const subtitle = `${LONG_ROLE}·${resolveLocalMachineDisplayName(null)}·Claude Code·Sonnet 5.5·最高·处理中`;
    await expect.poll(() => readSubtitle(win.meta), { message: "页头副标题", timeout: 8_000 }).toBe(subtitle);
    await waitRing(win, "24%");
    await expectRingInPlace(win);
    await waitDots(win, 1);

    await openSheet(win);
    await waitSheet(win, /对话自报/u);
    const text = await readSheetText(win.sheet);
    for (const piece of ["Claude Sonnet 5.5", "最高", "237k / 1M"]) expect.soft(text, `详情里有「${piece}」`).toContain(piece);
    for (const piece of [/5\s*小时\s*37%/u, /7\s*天\s*85%/u, /截至\s*5\s*分钟前/u]) expect.soft(text).toMatch(piece);
    expect.soft(text.match(/\d{1,2}:\d{2}\s*重置/gu)?.length ?? 0, "两条窗口都带重置时间").toBeGreaterThanOrEqual(2);
    const [sheet, trigger] = [await win.sheet.boundingBox(), await win.trigger.boundingBox()];
    if (sheet === null || trigger === null) throw new Error("details or trigger has no box");
    expect.soft(sheet.width, "弹出层不铺满宽度").toBeLessThanOrEqual(480);
    expect.soft(sheet.y, "弹出层从圆圈下方展开").toBeGreaterThanOrEqual(trigger.y + trigger.height - 2);

    await win.page.keyboard.press("Escape");
    await win.sheet.waitFor({ state: "hidden" });
    await openSheet(win);
    await win.page.mouse.click(DESKTOP.width * 0.45, DESKTOP.height * 0.6);
    await win.sheet.waitFor({ state: "hidden" });
  });
});

it("电脑：圆圈颜色对照样式令牌，24% 普通色、78% 黄色、93% 红色，agy 没有用量时灰环显示 — 且没有小红点", async () => {
  await withWindow(DESKTOP, "zh-CN", {}, async (win) => {
    const tokens = await readTierTokens(win.page);
    for (const [address, text, tier] of [["main", "24%", "normal"], ["warn", "78%", "warning"], ["crit", "93%", "critical"], ["gray", "—", "gray"]] as const) {
      await win.openAgent(address);
      await waitRing(win, text);
      const paint = await readTriggerPaint(win.trigger);
      expect.soft(tierOf(paint, tokens), `${address}「${text}」的颜色档`).toBe(tier);
      expect.soft(paint.textInside, `${address}「${text}」在圆圈内`).toBe(true);
    }
    await waitDots(win, 0);
  });
});

it("电脑：打开详情、对话有新回复都会重拉额度；用满时 100% 不溢出圆圈，自动压缩后退回普通色，都不刷新页面", async () => {
  await withWindow(DESKTOP, "zh-CN", {}, async (win) => {
    await liveBoard().report("compact", reported(0.2, 30, 52));
    await win.openAgent("compact");
    await waitRing(win, "93%");
    await win.page.evaluate("window.__headerNoReload = true");
    const beforeOpen = await settledAsks(win, "compact");
    await openSheet(win);
    await waitMoreAsks(win, "compact", beforeOpen, "打开详情后又问了一次额度");
    await waitSheet(win, /5\s*小时\s*30%/u);

    const beforeReply = await settledAsks(win, "compact");
    await liveBoard().report("compact", reported(0.2, 60, 52));
    liveBoard().append("compact", claudeReply(3, OPUS, 1_000_000, "额度又查了一遍。", "high"));
    await waitRing(win, "100%");
    expect.soft((await readTriggerPaint(win.trigger)).textInside, "三位数的 100% 在圆圈内").toBe(true);
    await waitMoreAsks(win, "compact", beforeReply, "新回复之后又问了一次额度");
    await waitSheet(win, /5\s*小时\s*60%/u);
    await win.page.keyboard.press("Escape");
    await win.sheet.waitFor({ state: "hidden" });

    liveBoard().append("compact", compactLine(41, 1_000_000, 280_000));
    await waitRing(win, "28%");
    expect.soft(tierOf(await readTriggerPaint(win.trigger), await readTierTokens(win.page)), "退回 28% 后是普通色").toBe("normal");
    expect(await win.page.evaluate("window.__headerNoReload === true"), "没有刷新页面").toBe(true);
  });
});

// ───────── 手机 ─────────
function expectNarrowHeader(layout: HeaderLayout, tag: string): void {
  expect.soft(layout.headerScroll, `${tag}：页头没有横向溢出`).toBeLessThanOrEqual(layout.headerClient);
  expect.soft(Math.max(layout.trigger.right, layout.menu.right), `${tag}：右侧按钮不超出视口`).toBeLessThanOrEqual(layout.docClient + 0.5);
  if (layout.left === null) throw new Error("phone header has no drawer button");
  expect.soft(layout.left.right, `${tag}：左边抽屉按钮不压标题和副标题`).toBeLessThanOrEqual(Math.min(layout.title.left, layout.meta.left) + 0.5);
  expect.soft(Math.max(layout.title.right, layout.meta.right), `${tag}：标题和副标题不压圆圈`).toBeLessThanOrEqual(layout.trigger.left + 0.5);
  expect.soft(layout.trigger.right, `${tag}：圆圈不压「⋯」`).toBeLessThanOrEqual(layout.menu.left + 0.5);
  for (const seg of layout.segments) {
    expect.soft(seg, `${tag}：副标题里的「${seg.seg}」完整可见`).toMatchObject({ found: true, clipped: false });
    expect.soft(seg.right, `${tag}：「${seg.seg}」不伸到圆圈底下`).toBeLessThanOrEqual(layout.trigger.left + 0.5);
  }
}

function expectBottomSheet(layout: SheetLayout, tag: string): void {
  expect.soft(Math.abs(layout.box.bottom - layout.innerHeight), `${tag}：抽屉贴着屏幕底边`).toBeLessThanOrEqual(1.5);
  expect.soft(layout.scrollWidth, `${tag}：抽屉内没有横向溢出`).toBeLessThanOrEqual(layout.clientWidth + 1);
  expect.soft(layout.minLeft, `${tag}：抽屉里的东西不伸出左边`).toBeGreaterThanOrEqual(layout.box.left - 1);
  expect.soft(layout.maxRight, `${tag}：抽屉里的东西不伸出右边`).toBeLessThanOrEqual(layout.box.right + 1);
  expect.soft(layout.docScroll, `${tag}：整页没有横向溢出`).toBeLessThanOrEqual(layout.docClient);
}

/** 开合两次抽屉：先点「关闭」收，注入 34px 底部安全区后再开，最后点遮罩收；底部留白只多出一层安全区。 */
async function expectSheetOpensAndCloses(win: HeaderWindow): Promise<void> {
  await setSafeAreaInsets(win.page, 0, 0);
  await openSheet(win);
  await waitSheet(win, /对话自报/u);
  const plain = await readSheetLayout(win.sheet);
  expectBottomSheet(plain, "没有安全区");
  await expectTypableFonts(win, "抽屉开着");
  await win.press(win.sheet.getByRole("button", { name: "关闭" }));
  await win.sheet.waitFor({ state: "hidden" });

  await setSafeAreaInsets(win.page, 0, 34);
  await openSheet(win);
  await waitSheet(win, /对话自报/u);
  const safe = await readSheetLayout(win.sheet);
  expectBottomSheet(safe, "34px 安全区");
  const grow = (safe.box.bottom - safe.contentBottom) - (plain.box.bottom - plain.contentBottom);
  expect.soft(grow, "抽屉底部留白吃到了安全区").toBeGreaterThanOrEqual(17);
  expect.soft(grow, "安全区只让一次，没有叠两层").toBeLessThanOrEqual(35);
  await win.page.touchscreen.tap(PHONE.width / 2, Math.max(8, safe.box.top / 2));
  await win.sheet.waitFor({ state: "hidden" });
}

/** 切到后台、断网、再切回来：额度重拉失败也不弹红条黄条，圆圈照常。 */
async function expectQuietOfflineReturn(win: HeaderWindow): Promise<void> {
  await watchAlarmBars(win.page);
  await win.cutQuota();
  const asked = win.quotaAsks("main");
  await dispatchVisibility(win.page, "hidden");
  await dispatchVisibility(win.page, "visible");
  await expect.poll(() => win.quotaAsks("main"), { message: "切回来重拉了一次额度", timeout: 4_000 }).toBeGreaterThan(asked);
  const quietWaitStart = await win.page.evaluate(() => performance.now());
  await win.page.waitForFunction((start) => performance.now() - start >= 2_500, quietWaitStart);
  expect.soft(await readAlarmBars(win.page), "没有报错红条、断网黄条或别的 role=alert 横幅").toEqual([]);
  await waitRing(win, "24%");
}

it("手机 390×844 手指 tap：页头不挤不溢出，圆圈够大好点，抽屉开合、字号、安全区都对，切后台回来断网不弹红条", async () => {
  await withWindow(PHONE, "zh-CN", {}, async (win) => {
    await liveBoard().report("main", FRESH_HIGH);
    for (const [address, ring, segments] of [
      ["warn", "78%", ["负责人", "Opus 5.5", "超高", "处理中"]],
      ["main", "24%", ["Sonnet 5.5", "最高", "处理中"]],
    ] as const) {
      await win.openAgent(address);
      await waitRing(win, ring);
      expectNarrowHeader(await readHeaderLayout(win, segments), address);
    }
    await waitDots(win, 1);
    const target = await win.trigger.boundingBox();
    expect.soft(Math.min(target?.width ?? 0, target?.height ?? 0), "圆圈触控区 ≥ 36×36px").toBeGreaterThanOrEqual(36);
    await expectTypableFonts(win, "抽屉没开");
    await expectSheetOpensAndCloses(win);
    await expectQuietOfflineReturn(win);
  });
});

it("手机 390×844 手指 tap：agy 对话的抽屉里有上下文用量与账号两档额度，数字不截断", async () => {
  await withWindow(PHONE, "zh-CN", { book: { agy: () => agyAccountQuota("agy", 37, 64) } }, async (win) => {
    await win.openAgent("agy");
    await waitRing(win, "45%");
    const paint = await readTriggerPaint(win.trigger);
    expect.soft(paint.textInside, "45% 在圆圈内").toBe(true);
    expect.soft(tierOf(paint, await readTierTokens(win.page)), "45% 是普通色").toBe("normal");
    await openSheet(win);
    await waitSheet(win, /450k \/ 1M.*5\s*小时\s*37%.*7\s*天\s*64%/u);
    expect.soft(await readSheetText(win.sheet), "有用量就不再说不报").not.toContain("不报上下文用量");
    expectBottomSheet(await readSheetLayout(win.sheet), "agy");
    const seen = await readTextCollisions(win.sheet);
    expect.soft(seen.overlaps, "没有两段字互相压住").toEqual([]);
    expect(seen.clipped.filter((t) => /450k|\d%|小时|天/u.test(t)), "数字都完整可见").toEqual([]);
  });
});

it("手机 375×812 英文（字最长）：已过期的对话自报额度在抽屉里不横滚、不互相压住、不被裁，旧的 85% 不标红、没有小红点", async () => {
  await withWindow(IPHONE_375, "en", {}, async (win) => {
    await liveBoard().report("warn", reported(20 + 10 / 60, 30, 85));
    await win.openAgent("warn");
    await waitRing(win, "78%");
    await openSheet(win);
    await waitSheet(win, /Self-reported.*Expired\s*·\s*As\s+of\s+20m\s+ago/u);
    expect.soft(await readSheetText(win.sheet), "英文详情里没有汉字").not.toMatch(/\p{Script=Han}/u);
    expectBottomSheet(await readSheetLayout(win.sheet), "英文 375");
    const seen = await readTextCollisions(win.sheet);
    expect.soft(seen.overlaps, "没有两段字互相压住").toEqual([]);
    expect.soft(seen.clipped.filter((t) => /Account quota|Self-reported|As of|Expired|5h|7d|%|Resets/u.test(t)), "额度一栏的字没有被裁").toEqual([]);
    expect.soft(await redsOf(win), "85% 不是高用量红色").not.toContain(await readTextColor(win.sheet.getByText("85%", { exact: true }).first()));
    await waitDots(win, 0);
  });
});

// ───────── 拨钟（后台的钟拨过去就不回头，放在最后） ─────────
it("电脑：详情开着、额度请求已断，拨钟越过过期时间后不刷新页面自动标「已过期」，小红点消失", async () => {
  await withWindow(DESKTOP, "zh-CN", { clock: true }, async (win) => {
    // 默认 15 分钟过期，离过期还差 50 秒。
    await liveBoard().report("warn", reported(14 + 10 / 60, 30, 85));
    await win.openAgent("warn");
    await openSheet(win);
    await waitSheet(win, /(?<!已过期\s*·\s*)截至\s*14\s*分钟前/u);
    await waitDots(win, 1);
    await win.page.evaluate("window.__headerNoReload = true");
    await win.cutQuota();
    await liveBoard().advance(win, 75_000);
    await waitSheet(win, /已过期\s*·\s*截至\s*1[56]\s*分钟前/u);
    expect.soft(await readSheetText(win.sheet), "旧的 7 天 85% 照样显示").toMatch(/7\s*天\s*85%/u);
    await waitDots(win, 0);
    expect(await win.page.evaluate("window.__headerNoReload === true"), "没有刷新页面").toBe(true);
  });
});
