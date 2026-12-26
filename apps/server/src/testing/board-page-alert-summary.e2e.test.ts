import { t } from "@orca-board/i18n";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import {
  contrastRatio, hueAndSaturation, overlaps, readLayout, readRegionCopy, readSummaryCard, within, type ConversationLayout, type SummaryCard,
} from "./board-page-alert-summary-page-test-fixture.ts";
import {
  DESKTOP, IPHONE, withSummaryBoard, type ColorScheme, type SceneNames, type SummaryBoard, type SummaryDevice,
} from "./board-page-alert-summary-test-fixture.ts";
import { aiSays, ownerSays, type ClaudeRecord } from "./board-wide-layout-scrollbar-test-fixture.ts";

// 真后台 + 预打包看板 + 真浏览器：页头下一行摘要的排版和点按。
// 场景：交办人开着「对接」的对话（最后一条回复首尾各有标记），后台照真实规则把 AI 状态推给看板；
// 桌面 1280×800 鼠标、iPhone 竖屏 390×844 hasTouch 手指 .tap()，系统配色深 / 浅各跑一遍；每种组合测 1 个、4 个要你动手的 AI。
// 1 个：对接自己先进入等你（正在看它，顶部不出），随后另一个 AI 等你，顶部一行写它的名字；点这一行直接进它的对话，进去后顶部不再提它。
// 4 个：对接之外 3 个 AI 等你、1 个出错，顶部只有一行，不写名字；电脑上写「3 个 AI 等你 · 1 个出错」整句，iPhone 上只显示图标加数字（3、1）且读屏（aria-label）保留整句；点这一行：电脑上不跳进任何对话，iPhone 上拉出左栏（对话列表抽屉）。
// 每种情况都量：
// - 不挡对话：提醒区跟消息区、最新回复首尾两行都不重叠；摘要出现前后最新回复首尾两行都完整落在消息区可见范围和屏幕内；
//   摘要只占一行：卡片高不超过 40px、文字只占一行，对话可见高度最多少 48px（旧版一条一行往下叠，3 条约占 iPhone 屏的四分之一）；
// - 跟看板同一套样式（量 `page-alert-summary` 本身）：四角圆角至少 4px、四边有边框且边框浅（边框色跟卡片底色对比度不超过 3）；底色不是蓝色块，
//   跟所在页面是同一套配色（两者对比度不超过 1.6）；文字对比度至少 4.5；
// - 状态词（等你、出错，取自双语词典）和多个时的个数：每处都在一行里、本身设成不许折行（white-space: nowrap），且没被截掉。
// 对外约定见 apps/board/src/testing/board-alerts/ 里页面提醒摘要那组测试的文件头
// （`page-alert-summary` / `page-alert-summary-open` / `page-alert-summary-dismiss`）。
// 测不了、留给真机核对的项：主屏幕独立窗口里摘要行与状态栏 / 安全区的间距；深浅截图由工人另交对接。

const NAMES: SceneNames = {
  viewed: "对接", w1: "看板样式工人（深色主题核对）", w2: "接口工人 · 提醒合并逻辑", w3: "测试工人-iPhone 竖屏回归", e1: "发布工人",
};
const OTHER_NAMES = [NAMES.w1, NAMES.w2, NAMES.w3, NAMES.e1];
const REGION = t("zh-CN", "board.page_alert_region_aria");
const WAITING = t("zh-CN", "board.status_waiting");
const ERROR = t("zh-CN", "board.status_error");
const FIRST_LINE_MARK = "最新回复第一行";
const LAST_LINE_MARK = "最新回复最后一行";
const MARKS = [FIRST_LINE_MARK, LAST_LINE_MARK] as const;
const ONE_ROW_CARD_PX = 40;
const ONE_ROW_BUDGET_PX = 48;
const WAIT = { timeout: 8_000, interval: 100 } as const;

/** 对接这段对话：交办人和它来回几轮，最后一条回复首尾各带一个标记，中间三段正文。 */
function viewedConversation(): readonly ClaudeRecord[] {
  const records: ClaudeRecord[] = [ownerSays(1, "看板顶部的提醒条在 iPhone 上盖住了对话，先查一下是哪一层把它叠上去的。")];
  for (let step = 1; step <= 6; step += 1) {
    records.push(aiSays(10 + step, `第 ${String(step)} 步：读了 PageAlertStack 和对话页的布局，提醒条放在页头和消息区之间，记下这一层的高度和滚动位置，再看下一层。`));
  }
  records.push(ownerSays(40, "好，照方案 A 改成页头下一行摘要。"));
  records.push(aiSays(50, [
    `${FIRST_LINE_MARK}：顶部只留一行摘要，只数别的 AI 里等你和出错的。`,
    "一个时写它的名字，多个时写个数；正在看的这段对话不算，状态解决了它自己消失。",
    `卡片用看板现有的圆角和浅边框，状态词不折行。${LAST_LINE_MARK}。`,
  ].join("\n\n")));
  return records;
}

function shownSummary(page: Page) {
  return page.getByTestId("page-alert-summary").filter({ visible: true });
}

/** 对话打开、最新回复首尾都排好以后，摘要来之前的样子。 */
async function settledLayout(page: Page): Promise<ConversationLayout> {
  await expect.poll(async () => {
    const layout = await readLayout(page, REGION, MARKS);
    return layout.scroller !== null && layout.first !== null && layout.last !== null;
  }, { message: "对话消息区和最新回复首尾标记都显示出来", ...WAIT }).toBe(true);
  return readLayout(page, REGION, MARKS);
}

function linesProblems(layout: ConversationLayout, when: string): readonly string[] {
  const { scroller, first, last } = layout;
  if (scroller === null || first === null || last === null) return [`${when}找不到对话消息区或最新回复的首尾标记`];
  return ([["第一行", first], ["最后一行", last]] as const).flatMap(([name, line]) => [
    ...(within(line, scroller) ? [] : [`${when}最新回复的${name}不在消息区可见范围内`]),
    ...(within(line, { top: 0, bottom: layout.viewportHeight }) ? [] : [`${when}最新回复的${name}不在屏幕内`]),
  ]);
}

function layoutProblems(before: ConversationLayout, after: ConversationLayout): readonly string[] {
  const { scroller, first, last } = after;
  if (scroller === null || first === null || last === null) return linesProblems(after, "摘要出现后");
  const problems: string[] = after.summaries.length === 1 ? [] : [`顶部显示着 ${String(after.summaries.length)} 行摘要，应为 1 行`];
  for (const box of [...after.regions, ...after.summaries]) {
    if (overlaps(box, scroller)) problems.push("提醒区盖在对话消息区上");
    if (overlaps(box, first) || overlaps(box, last)) problems.push("提醒区压住最新回复");
  }
  problems.push(...linesProblems(after, "摘要出现后"));
  const lost = (before.scroller?.clientHeight ?? 0) - scroller.clientHeight;
  if (lost > ONE_ROW_BUDGET_PX) problems.push(`摘要让对话可见高度少了 ${String(Math.round(lost))}px，超过一行的 ${String(ONE_ROW_BUDGET_PX)}px`);
  return problems;
}

async function expectConversationKept(page: Page, before: ConversationLayout): Promise<void> {
  await expect.poll(async () => layoutProblems(before, await readLayout(page, REGION, MARKS)), { message: "摘要只占一行、不挡对话最新回复", ...WAIT }).toEqual([]);
}

const rgb = (c: readonly number[]): string => `rgb(${c.slice(0, 3).map((v) => String(Math.round(v))).join(", ")})`;

function cardProblems(card: SummaryCard): readonly string[] {
  if (card === null) return ["找不到显示着的摘要卡片"];
  const problems: string[] = [];
  if (card.height > ONE_ROW_CARD_PX) problems.push(`摘要卡片高 ${String(Math.round(card.height))}px，超过一行的 ${String(ONE_ROW_CARD_PX)}px`);
  if (card.textLines !== 1) problems.push(`摘要文字占了 ${String(card.textLines)} 行：${card.innerText}`);
  if (Math.min(...card.radii) < 4) problems.push(`四角圆角不足 4px：${card.radii.join(" / ")}`);
  const bordered = card.borderWidths.every((w, i) => w >= 1 && card.borderStyles[i] !== "none");
  if (!bordered && card.boxShadow === "none") problems.push(`四边没有边框：${card.borderWidths.join(" / ")}`);
  if (bordered && contrastRatio(card.border, card.background) > 3) problems.push(`边框 ${rgb(card.border)} 太重，不是浅边框`);
  const { hue, saturation } = hueAndSaturation(card.background);
  if (hue >= 190 && hue <= 260 && saturation >= 0.3) problems.push(`底色是蓝色块 ${rgb(card.background)}`);
  const onPage = contrastRatio(card.background, card.behind);
  if (onPage > 1.6) problems.push(`底色 ${rgb(card.background)} 跟所在页面 ${rgb(card.behind)} 不是同一套配色（对比度 ${onPage.toFixed(2)}）`);
  const text = contrastRatio(card.text, card.background);
  if (text < 4.5) problems.push(`文字 ${rgb(card.text)} 对比度只有 ${text.toFixed(2)}`);
  return problems;
}

function statusWordProblems(card: SummaryCard, expected: readonly string[]): readonly string[] {
  if (card === null) return ["找不到显示着的摘要卡片"];
  const missing = expected.filter((word) => !card.words.some((f) => f.word === word));
  return [
    ...missing.map((word) => `摘要里没有「${word}」`),
    ...card.words.flatMap((f) => [
      ...(f.lines > 1 ? [`「${f.word}」折成了 ${String(f.lines)} 行`] : []),
      ...(f.noWrap ? [] : [`「${f.word}」没设成不许折行`]),
      ...(f.clipped ? [`「${f.word}」被截掉了一部分`] : []),
    ]),
  ];
}

/** `words`：这一行里必须看得见的字（状态词，或多个时的个数），每处都不折行、不被截掉。 */
async function expectSummaryLooksRight(page: Page, before: ConversationLayout, words: readonly string[]): Promise<void> {
  await expectConversationKept(page, before);
  const card = await readSummaryCard(page, REGION, [...new Set([WAITING, ERROR, ...words])]);
  expect(cardProblems(card), "摘要卡片：一行、圆角浅边框、跟看板同配色").toEqual([]);
  expect(statusWordProblems(card, words), "状态词和个数不折行、不被截掉").toEqual([]);
}

async function headerSays(page: Page, text: string): Promise<void> {
  await expect.poll(() => page.getByTestId("conversation-header-meta").filter({ visible: true }).first().innerText(), { message: `页头写着「${text}」`, ...WAIT }).toContain(text);
}

/** 对接自己进入等你（正在看它，顶部不出摘要；输入框换成回答区），排好以后量摘要来之前的样子。 */
async function viewedNeedsYou(board: SummaryBoard): Promise<ConversationLayout> {
  await board.fire("viewed");
  await headerSays(board.page, WAITING);
  const before = await settledLayout(board.page);
  expect(before.summaries, "正在看的对接进入等你，顶部不出摘要").toEqual([]);
  expect(linesProblems(before, "摘要出现前"), "摘要出现前最新回复首尾两行都看得见").toEqual([]);
  return before;
}

async function oneCase(board: SummaryBoard): Promise<void> {
  const { page } = board;
  const before = await viewedNeedsYou(board);
  await board.fire("w2");
  await expect.poll(async () => (await shownSummary(page).count()) === 1 ? shownSummary(page).innerText() : "", { message: `顶部一行写着「${NAMES.w2}」`, ...WAIT }).toContain(NAMES.w2);
  expect(await readRegionCopy(page, REGION), "正在看的对接不算").not.toContain(NAMES.viewed);
  await expectSummaryLooksRight(page, before, [WAITING]);

  await board.press(shownSummary(page).getByTestId("page-alert-summary-open"));
  await expect.poll(() => page.getByTestId("conversation-view").filter({ visible: true }).first().innerText(), { message: `点这一行直接进「${NAMES.w2}」的对话`, ...WAIT }).toContain(NAMES.w2);
  await expect.poll(() => shownSummary(page).count(), { message: "进去以后顶部不再提它；对接还在等你，于是写对接", ...WAIT }).toBe(1);
  expect(await shownSummary(page).innerText(), "离开了对接，它照常算进来").toContain(NAMES.viewed);
}

async function manyCase(board: SummaryBoard): Promise<void> {
  const { page } = board;
  const before = await viewedNeedsYou(board);
  for (const key of ["w1", "w2", "w3", "e1"] as const) await board.fire(key);
  const expectedLabel = `${t("zh-CN", "board.page_alert_summary_lead", { count: 3 })}${WAITING}${t("zh-CN", "board.page_alert_summary_more", { count: 1 })}${ERROR}`;
  if (board.device.touch) {
    await expect.poll(async () => (await shownSummary(page).count()) === 1 ? shownSummary(page).innerText() : "", {
      message: "iPhone 顶部只有一行，屏幕只显示图标加数字 3、1（正在看的对接不算）", ...WAIT,
    }).toMatch(/^\s*3\s+1\s*$/u);
  } else {
    await expect.poll(async () => (await shownSummary(page).count()) === 1 ? shownSummary(page).innerText() : "", {
      message: "电脑顶部只有一行，写着 3 个等你、1 个出错（正在看的对接不算）", ...WAIT,
    }).toMatch(/(?<!\d)3\s*个[\s\S]*(?<!\d)1\s*个/u);
  }
  expect(await shownSummary(page).getByTestId("page-alert-summary-open").getAttribute("aria-label"), "打开按钮读屏名字保留整句").toBe(expectedLabel);
  const copy = await readRegionCopy(page, REGION);
  expect([NAMES.viewed, ...OTHER_NAMES].filter((name) => copy.includes(name)), "多个时不写 AI 名，不一条一行").toEqual([]);
  expect(await page.getByTestId("page-alert").filter({ visible: true }).count(), "不再给每个 AI 各出一条").toBe(0);
  await expectSummaryLooksRight(page, before, board.device.touch ? ["3", "1"] : [WAITING, ERROR]);

  await board.press(shownSummary(page).getByTestId("page-alert-summary-open"));
  if (board.device.touch) {
    await expect.poll(() => page.getByRole("dialog").filter({ visible: true }).getByTestId("project-list").count(), { message: "iPhone 上轻触拉出左栏", ...WAIT }).toBe(1);
  } else {
    await headerSays(page, WAITING);
    expect(await page.getByTestId("conversation-view").filter({ visible: true }).first().innerText(), "电脑上不跳进任何一个对话").toContain(NAMES.viewed);
  }
}

const DEVICES: readonly { readonly label: string; readonly device: SummaryDevice }[] = [
  { label: "桌面 1280×800 鼠标", device: DESKTOP },
  { label: "iPhone 竖屏 390×844 触屏", device: IPHONE },
];

/** 起场景、打开对接的对话（开始时谁都没事，顶部没有摘要），再跑 `run`。 */
async function inScene(device: SummaryDevice, scheme: ColorScheme, run: (board: SummaryBoard) => Promise<void>): Promise<void> {
  await withSummaryBoard({ device, scheme, names: NAMES, conversation: viewedConversation(), lastText: LAST_LINE_MARK }, async (board) => {
    expect((await settledLayout(board.page)).summaries, "开始时顶部没有摘要").toEqual([]);
    await run(board);
  });
}

describe.each(DEVICES)("$label", ({ label, device }) => {
  describe.each(["dark", "light"] as const)("系统配色 %s", (scheme) => {
    it(`1 个（${label}，${scheme}）：正在看的对接不出；另一个 AI 等你时顶部一行写它的名字，圆角浅边框、跟看板同配色、状态词不折行、不挡对话最后一行；${device.touch ? "轻触" : "点"}这一行直接进它的对话`, async () => {
      expect.hasAssertions();
      await inScene(device, scheme, oneCase);
    });

    it(`4 个（${label}，${scheme}）：3 个等你、1 个出错只占一行写个数、不挡对话最后一行；${device.touch ? "轻触这一行拉出左栏" : "点这一行不跳进任何对话"}`, async () => {
      expect.hasAssertions();
      await inScene(device, scheme, manyCase);
    });
  });
});
