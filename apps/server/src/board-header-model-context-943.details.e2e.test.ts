import { afterAll, beforeAll, expect, it } from "vitest";
import { DETAIL_BOOK, headerTerminals, readSheetText, readSubtitle } from "./board-header-model-context-943-cases-test-fixture.ts";
import { readSheetLayout, readTriggerPaint, readTypableFonts, type SheetLayout } from "./board-header-model-context-943-measure-test-fixture.ts";
import {
  DESKTOP, PHONE, startHeaderBoard, type HeaderBoard, type HeaderLocale, type HeaderViewport, type HeaderWindow,
} from "./board-header-model-context-943-test-fixture.ts";
import { dispatchVisibility, readAlarmBars, scanPrivateText, setSafeAreaInsets, watchAlarmBars } from "./board-quota-measure-test-fixture.ts";

// #943 验收测试（#737 对话页头 2/2）第 3、4、5 条：点上下文圆圈弹出的详情（电脑鼠标点 → Popover；手机 390×844 触屏 tap → 底部抽屉）、
// iPhone 常见坑核对（dev-trial/prompts/iphone-pitfalls.md 第 1、3、6、7 条）、中英双语显示。第 1、2 条在 board-header-model-context-943.e2e.test.ts，
// 夹具与样例见 board-header-model-context-943-*-test-fixture.ts（账号额度回包见样例里的 DETAIL_BOOK）。
//
// 真机核对项（测试里测不了，判单时交负责人转对接在 iPhone 上看）：
//   1. 加到主屏幕的独立窗口里，页头顶部贴状态栏、详情底部抽屉贴底部横条的安全区是否刚好（不压状态栏、底下不空一块）；
//   2. 圆圈里「100%」三位数与圆环之间的字距观感（不贴环、不溢出）。

const TERMINALS = headerTerminals({
  ownerAsk: "部署前帮我核对一下额度：claude-pro 那个号 5 小时窗口是不是快满了？",
  boldReply: "**额度提醒。**5 小时窗口已用 81%，大约 2 小时后重置；7 天窗口 40%，还算宽裕（Pro 套餐，按 UTC+8 计）。",
  longReply: [
    "长段落：先说结论，agy 不报上下文用量，所以圆圈只能显示「—」，我们不去猜；Claude Code 这边按 1M 满额窗口算，",
    "237k / 1M 约等于 24%。另外 iPhone 主屏独立窗口里底部横条的安全区只让一次，抽屉自己吃，页面外层不再加。",
    "**补充。**中文和English不加空格混排、全角标点「」（）！？……都要正常折行，不撑出横向滚动条。",
  ].join(""),
  longRole: "移动端发布与灰度回滚值守协调人",
});
const SHEET_TITLE = { "zh-CN": "模型与用量", en: "Model & usage" } as const;
const LABELS = {
  "zh-CN": { trigger: /上下文用量/u, sheetTitle: SHEET_TITLE["zh-CN"] },
  en: { trigger: /context usage/iu, sheetTitle: SHEET_TITLE.en },
} as const;

/** 思考强度五档在副标题里的字（地址 → 档位词）。 */
const EFFORT_WORDS: Readonly<Record<HeaderLocale, readonly (readonly [string, string])[]>> = {
  "zh-CN": [["t4", "低"], ["t6", "中"], ["t2", "高"], ["t1", "超高"], ["t8", "最高"]],
  en: [["t4", "Low"], ["t6", "Medium"], ["t2", "High"], ["t1", "XHigh"], ["t8", "Max"]],
};

let board: HeaderBoard | null = null;

beforeAll(async () => {
  board = await startHeaderBoard(TERMINALS, LABELS);
});

afterAll(async () => {
  await board?.close();
});

async function withWindow(vp: HeaderViewport, locale: HeaderLocale, body: (win: HeaderWindow) => Promise<void>): Promise<void> {
  if (board === null) throw new Error("#943 header board was not started");
  const win = await board.open(vp, locale, DETAIL_BOOK);
  try {
    await body(win);
  } finally {
    await win.close();
  }
}

/** 点（手机 tap）上下文圆圈，等详情出来，返回详情文字。 */
async function showSheet(win: HeaderWindow): Promise<string> {
  await win.trigger.waitFor({ state: "visible", timeout: 8_000 });
  await win.press(win.trigger);
  await win.sheet.waitFor({ state: "visible" });
  return readSheetText(win.sheet);
}

async function openSheet(win: HeaderWindow, address: string): Promise<string> {
  await win.openAgent(address);
  return showSheet(win);
}

/** 详情里从 from 起到最后一个 to 之前的那一栏；找不到就是空串。 */
function between(text: string, from: string, to: string): string {
  const [start, end] = [text.indexOf(from), text.lastIndexOf(to)];
  return start >= 0 && end > start ? text.slice(start, end) : "";
}
const after = (text: string, from: string): string => (text.includes(from) ? text.slice(text.lastIndexOf(from)) : "");
const RESET_RE = /\d{1,2}:\d{2}\s*重置/gu;
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/u;

interface DetailCase {
  readonly address: string;
  readonly what: string;
  readonly must: readonly string[];
  readonly resets: number;
  readonly context?: readonly string[];
  readonly account?: string;
}

const DETAIL_CASES: readonly DetailCase[] = [
  { address: "t1", what: "模型全名、超高、237k / 1M、#2 · claude-pro、5 小时 81% 与 7 天 40% 及重置时间", resets: 2,
    must: ["Claude Opus 5.5", "超高", "237k / 1M", "#2 · claude-pro", "5 小时", "81%", "7 天", "40%"] },
  { address: "t3", what: "780k / 1M，没有 5 小时限制的账号显示「不限」", resets: 1, must: ["Claude Opus 5.5", "780k / 1M", "#4", "5 小时", "不限", "7 天", "30%"] },
  { address: "t2", what: "agy：上下文显示 — 与「agy 不报上下文用量」", resets: 0, must: ["Gemini 4 Neon", "高"], context: ["—", "agy 不报上下文用量"] },
  { address: "t6", what: "认不出账号时账号额度显示 —", resets: 0, must: ["Claude Opus 5.5", "1M / 1M"], account: "—" },
  { address: "t4", what: "未配置额度命令时显示「查不到 · 未配置」", resets: 0, must: ["Claude Sonnet 5.5", "低", "930k / 1M", "查不到 · 未配置"] },
];

// ───────── 第 3 条：详情 ─────────
for (const c of DETAIL_CASES) {
  it(`#943 第 3 条 电脑 1280×800 鼠标点圆圈弹出详情（${c.address}）：${c.what}；页面上没有邮箱`, async () => {
    await withWindow(DESKTOP, "zh-CN", async (win) => {
      const text = await openSheet(win, c.address);
      for (const piece of c.must) expect.soft(text, `详情里有「${piece}」`).toContain(piece);
      expect.soft(text.match(RESET_RE)?.length ?? 0, `详情里有 ${String(c.resets)} 个以上「hh:mm 重置」`).toBeGreaterThanOrEqual(c.resets);
      for (const piece of c.context ?? []) expect.soft(between(text, "上下文用量", "账号额度"), `上下文用量一栏有「${piece}」`).toContain(piece);
      expect.soft(after(text, "账号额度"), "详情里有「账号额度」一栏").not.toBe("");
      expect.soft(after(text, "账号额度"), `账号额度一栏有「${c.account ?? ""}」`).toContain(c.account ?? "");
      expect.soft(text, "详情里没有邮箱").not.toMatch(EMAIL_RE);
      expect(await scanPrivateText(win.page, []), "整个页面（文字与属性）没有邮箱").toEqual([]);
    });
  });
}

it("#943 第 3 条 电脑 1280×800：鼠标点圆圈弹出的是锚在页头下方的 Popover（不是铺满的抽屉），按 Esc 关闭，点外面也关闭", async () => {
  await withWindow(DESKTOP, "zh-CN", async (win) => {
    await openSheet(win, "t1");
    const [sheet, trigger] = [await win.sheet.boundingBox(), await win.trigger.boundingBox()];
    expect.soft(sheet?.width ?? 0, "Popover 不铺满宽度（≤ 480px）").toBeLessThanOrEqual(480);
    expect.soft(sheet?.y ?? 0, "Popover 从圆圈下方展开").toBeGreaterThanOrEqual((trigger?.y ?? 0) + (trigger?.height ?? 0) - 2);
    await win.page.keyboard.press("Escape");
    await win.sheet.waitFor({ state: "hidden" });
    await win.press(win.trigger);
    await win.sheet.waitFor({ state: "visible" });
    const view = await win.page.getByTestId("conversation-view").boundingBox();
    await win.page.mouse.click((view?.x ?? 0) + (view?.width ?? 0) * 0.3, (view?.y ?? 0) + (view?.height ?? 0) * 0.6);
    await win.sheet.waitFor({ state: "hidden" });
    expect(await win.sheet.count(), "点外面后详情收起").toBe(0);
  });
});

function expectBottomSheet(layout: SheetLayout, tag: string): void {
  expect.soft(Math.abs(layout.box.bottom - layout.innerHeight), `${tag}：抽屉贴着屏幕底边`).toBeLessThanOrEqual(1.5);
  expect.soft(layout.scrollWidth, `${tag}：抽屉内没有横向溢出`).toBeLessThanOrEqual(layout.clientWidth + 1);
  expect.soft(layout.minLeft, `${tag}：抽屉里的东西不伸出左边`).toBeGreaterThanOrEqual(layout.box.left - 1);
  expect.soft(layout.maxRight, `${tag}：抽屉里的东西不伸出右边`).toBeLessThanOrEqual(layout.box.right + 1);
  expect.soft(layout.docScroll, `${tag}：整页没有横向溢出`).toBeLessThanOrEqual(layout.docClient);
}

it("#943 第 3 条 手机 390×844 触屏：圆圈触控区 ≥ 36×36px，手指 tap 打开底部抽屉、抽屉内无横向溢出，tap 关闭按钮或遮罩都能收起", async () => {
  await withWindow(PHONE, "zh-CN", async (win) => {
    await win.openAgent("t1");
    const target = await win.trigger.boundingBox();
    expect.soft(target?.width ?? 0, "圆圈触控区宽 ≥ 36px").toBeGreaterThanOrEqual(36);
    expect.soft(target?.height ?? 0, "圆圈触控区高 ≥ 36px").toBeGreaterThanOrEqual(36);
    const text = await showSheet(win);
    expect.soft(text, "抽屉里是 t1 的详情").toContain("237k / 1M");
    const layout = await readSheetLayout(win.sheet);
    expectBottomSheet(layout, "手机");
    await win.sheet.getByRole("button", { name: "关闭" }).tap();
    await win.sheet.waitFor({ state: "hidden" });
    await win.trigger.tap();
    await win.sheet.waitFor({ state: "visible" });
    await win.page.touchscreen.tap(PHONE.width / 2, Math.max(8, layout.box.top / 2));
    await win.sheet.waitFor({ state: "hidden" });
    expect(await win.sheet.count(), "tap 遮罩后抽屉收起").toBe(0);
  });
});

// ───────── 第 4 条：iPhone 常见坑 ─────────
it("#943 第 4 条（iphone-pitfalls 第 1、7 条）手机触屏：打开详情抽屉前后，页面上所有可输入控件的字号都 ≥ 16px", async () => {
  await withWindow(PHONE, "zh-CN", async (win) => {
    await win.openAgent("t1");
    const before = await readTypableFonts(win.page);
    await showSheet(win);
    const opened = await readTypableFonts(win.page);
    expect([...before, ...opened].filter((c) => c.fontSize < 16), "没有字号 < 16px 的输入控件").toEqual([]);
  });
});

it("#943 第 4 条（第 3 条）手机触屏：注入 --space-safe-bottom: 34px 后只有抽屉自己让出一次底部安全区，不叠两层", async () => {
  await withWindow(PHONE, "zh-CN", async (win) => {
    await win.openAgent("t1");
    await setSafeAreaInsets(win.page, 0, 0);
    await showSheet(win);
    const plain = await readSheetLayout(win.sheet);
    await win.sheet.getByRole("button", { name: "关闭" }).tap();
    await win.sheet.waitFor({ state: "hidden" });
    await setSafeAreaInsets(win.page, 0, 34);
    await win.trigger.tap();
    await win.sheet.waitFor({ state: "visible" });
    const safe = await readSheetLayout(win.sheet);
    expectBottomSheet(safe, "注入 34px 安全区");
    const grow = (safe.box.bottom - safe.contentBottom) - (plain.box.bottom - plain.contentBottom);
    expect.soft(grow, `抽屉底部留白随安全区变大（多了 ${grow.toFixed(1)}px），吃到了安全区`).toBeGreaterThanOrEqual(17);
    expect(grow, `抽屉底部留白只多一层安全区（多了 ${grow.toFixed(1)}px ≤ 35px），没有叠两层`).toBeLessThanOrEqual(35);
  });
});

it("#943 第 4 条（第 6 条）手机触屏：切后台再切回页面时额度请求断网失败，也不弹出报错红条或断网黄条，圆圈照常显示", async () => {
  await withWindow(PHONE, "zh-CN", async (win) => {
    await win.openAgent("t1");
    await expect.poll(() => win.quotaCalls("t1"), { message: "先读到一次额度", timeout: 8_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await readTriggerPaint(win.trigger)).visibleText, { timeout: 8_000 }).toContain("24%");
    await watchAlarmBars(win.page);
    win.cutQuota();
    await dispatchVisibility(win.page, "hidden");
    await dispatchVisibility(win.page, "visible");
    await win.page.waitForTimeout(2_500);
    expect.soft(await readAlarmBars(win.page), "切回页面后没有报错红条、断网黄条或别的 role=alert 横幅").toEqual([]);
    expect((await readTriggerPaint(win.trigger)).visibleText, "圆圈照常显示 24%").toContain("24%");
  });
});

// ───────── 第 5 条：中英双语 ─────────
const SHEET_WORDS: Readonly<Record<HeaderLocale, Readonly<Record<string, readonly string[]>>>> = {
  "zh-CN": { t1: [SHEET_TITLE["zh-CN"], "超高", "5 小时", "7 天"], t3: ["不限"], t2: ["第三方模型", "高"] },
  en: { t1: [SHEET_TITLE.en, "XHigh", "5h", "7d"], t3: ["Unlimited"], t2: ["Third-party", "High"] },
};

for (const locale of ["zh-CN", "en"] as const) {
  it(`#943 第 5 条 ${locale}：副标题里思考强度五档（${EFFORT_WORDS[locale].map(([, w]) => w).join(" / ")}）按语言显示`, async () => {
    await withWindow(DESKTOP, locale, async (win) => {
      for (const [address, word] of EFFORT_WORDS[locale]) {
        await win.openAgent(address);
        await expect.poll(() => readSubtitle(win.meta), { message: `${address} 副标题里的强度词`, timeout: 8_000 }).toContain(`·${word}·`);
      }
    });
  });

  it(`#943 第 5 条 ${locale}：详情标题、思考强度、额度窗口（5 小时 / 7 天）、不限与第三方模型按语言显示${locale === "en" ? "，英文详情里没有汉字" : ""}`, async () => {
    await withWindow(DESKTOP, locale, async (win) => {
      for (const [address, words] of Object.entries(SHEET_WORDS[locale])) {
        const text = await openSheet(win, address);
        for (const word of words) expect.soft(text, `${address} 详情里有「${word}」`).toContain(word);
        expect.soft(locale === "zh-CN" || !/\p{Script=Han}/u.test(text), `英文详情里没有汉字（实际：${text}）`).toBe(true);
        await win.page.keyboard.press("Escape");
        await win.sheet.waitFor({ state: "hidden" });
      }
    });
  });
}
