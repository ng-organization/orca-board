import type { SlashCommand } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  clearComposer,
  commandList,
  readComposer,
  readOptions,
  readPickerGeometry,
  typeInComposer,
} from "../board-composer-slash-picker-page-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { dispatchRealTouchSwipe } from "../board-swipe-open-drawer-test-fixture.ts";
import { AGY_AGENT_ID, DONE_MARK, withAgyBoard, type AgyBoard } from "./board-agy-slash-picker-1173-test-fixture.ts";

// #1173 验收标准第 4 条（并带第 1–3 条的界面一半）：电脑 1280×800 用鼠标和上下键回车选，
// 手机 390×844 开触屏、50 多条候选、改 visualViewport 模拟软键盘弹起，用手指滑动列表再点选（.tap()，不拿 click 冒充手指）。
// 看的都是页面上看得见的东西：agy 对话敲 / 立即弹出列表；grill-me 只有一条且带「内置」角标；/pact、/ch、/gwd、中文简介即时筛选；
// 选中发出后终端整句收到 /<名字> …（不走逐键 terminal.keys），气泡下出现「已加载技能 <名字>」（英文界面 Loaded skill <名字>）；
// 手机上键盘弹起时列表不被键盘盖住、页面和列表都没有横向滚动。
//
// 真机核对项（照 dev-trial/prompts/iphone-pitfalls.md，自动测不了，交负责人转对接在 iPhone Safari 和加到主屏幕的窗口里各过一遍）：
// 1. 第 7 条手指操作：候选列表用手指上下滑有惯性、滑到头不带着整页或对话一起滚；滑动松手不会误选中某一条。
// 2. 第 7 条手指点选上屏：手指点一条候选，/<名字> 和空格立刻进输入框，软键盘不收起、不闪一下再弹出，光标停在末尾。
// 3. 第 4 条键盘变化：键盘开着时边打字边筛选（列表变短变长），列表始终贴在输入框上方、不钻到键盘后面。
// 4. 第 1 条字号：点输入框和点候选都不触发整页放大。

const KEYBOARD_VISIBLE_HEIGHT = 844 - 336;

const command = (name: string, description: string, builtin = false): SlashCommand => ({
  name, description, argumentHint: builtin ? null : "[topic]", aliases: [], builtin,
});

/** 56 条：内置 grill-me / compact / plan / clear / effort，自定义 compact-handoff / grill-with-docs / deploy-preview，再加 skill-01 … skill-48。 */
const AGY_COMMANDS: readonly SlashCommand[] = [
  command("grill-me", "Grill the user about a plan, one question at a time", true),
  command("compact", "Free up context with a summary", true),
  command("compact-handoff", "把当前对话压缩成交接文档"),
  command("grill-with-docs", "Interview the owner against the project docs"),
  command("deploy-preview", "一键部署到预发环境"),
  command("plan", "Think and plan before acting", true),
  command("clear", "Start over with an empty context", true),
  command("effort", "Change how hard the model thinks", true),
  ...[...Array(48).keys()].map((i) => command(`skill-${String(i + 1).padStart(2, "0")}`, `Fixture skill number ${String(i + 1)}`)),
];
const COMMAND_NAMES: readonly string[] = AGY_COMMANDS.map((c) => c.name);

async function openListWith(page: Page, typed: string): Promise<void> {
  await clearComposer(page);
  await typeInComposer(page, typed);
  await commandList(page).waitFor({ state: "visible" });
}

async function listedNames(page: Page): Promise<readonly (string | null)[]> {
  return (await readOptions(page, COMMAND_NAMES)).options.map((option) => option.name);
}

async function expectFiltered(page: Page, query: string, target: string): Promise<void> {
  await openListWith(page, `/${query}`);
  await expect.poll(() => listedNames(page), { message: `「/${query}」应即时筛出 ${target}`, timeout: 3_000 }).toContain(target);
}

async function expectSentAndEchoed(board: AgyBoard, text: string, skill: string, echo: string): Promise<void> {
  await expect.poll(() => board.terminalSends().map((s) => s.text), { message: "终端整句收到这条命令", timeout: 5_000 }).toContain(text);
  expect(board.terminalSends().filter((s) => s.text === text).every((s) => s.terminal === "t2"), "发给的是 agy 的终端").toBe(true);
  expect(board.rpcMethods(), "agy 不走 Claude 专用的逐键模拟").not.toContain("terminal.keys");
  const view = board.page.getByTestId("conversation-view");
  await view.getByText(text, { exact: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await view.getByText(`${echo} ${skill}`, { exact: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await view.getByText(DONE_MARK, { exact: false }).first().waitFor({ state: "visible", timeout: 8_000 });
}

it("#1173 电脑（1280×800）：agy 对话敲 / 立即弹出全部候选，grill-me 唯一且带「内置」角标，真模糊搜索即时筛选，上下键回车选中", async () => {
  await withAgyBoard({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: "zh-CN" }, AGY_COMMANDS, async (board) => {
    const { page } = board;
    const placeholder = await page.getByTestId("composer-textarea").getAttribute("placeholder");
    expect(placeholder ?? "", "agy 的输入框占位文字提示可以用 /").toContain("/");
    await openListWith(page, "/");
    await expect.poll(() => listedNames(page), { message: "敲 / 后列出全部候选", timeout: 3_000 }).toHaveLength(AGY_COMMANDS.length);
    expect(board.listRequests(), "向后台要的是 agy 这个 AI 的清单").toContain(AGY_AGENT_ID);
    const grill = (await readOptions(page, COMMAND_NAMES)).options.filter((option) => option.name === "grill-me");
    expect(grill, "grill-me 只有一条").toHaveLength(1);
    expect(grill[0]?.text ?? "", "grill-me 带「内置」角标").toContain("内置");

    await expectFiltered(page, "pact", "compact-handoff");
    await expectFiltered(page, "ch", "compact-handoff");
    await expectFiltered(page, "gwd", "grill-with-docs");
    await expectFiltered(page, "压缩", "compact-handoff");
    await expectFiltered(page, "部署", "deploy-preview");
    await openListWith(page, "/compact");
    await expect.poll(async () => (await listedNames(page)).slice(0, 2), { message: "精确命中 compact 排在 compact-handoff 前", timeout: 3_000 })
      .toEqual(["compact", "compact-handoff"]);

    await openListWith(page, "/");
    const start = (await readOptions(page, COMMAND_NAMES)).highlightedIndex;
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    const listed = await readOptions(page, COMMAND_NAMES);
    const expectedIndex = start < 0 ? 0 : start + 1;
    expect(listed.highlightedIndex, "↓↓↑ 后高亮落在起点下面一条").toBe(expectedIndex);
    await page.keyboard.press("Enter");
    await commandList(page).waitFor({ state: "hidden" });
    expect((await readComposer(page)).value).toBe(`/${listed.options[expectedIndex]?.name ?? "?"} `);
  });
});

it("#1173 电脑（1280×800）：鼠标点选自定义技能、补参数回车发出，终端整句收到，气泡下显示「已加载技能」", async () => {
  await withAgyBoard({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: "zh-CN" }, AGY_COMMANDS, async (board) => {
    const { page } = board;
    await openListWith(page, "/pact");
    await page.getByRole("option").filter({ hasText: "/compact-handoff" }).first().click();
    await commandList(page).waitFor({ state: "hidden" });
    expect((await readComposer(page)).value).toBe("/compact-handoff ");
    await page.keyboard.type("收尾");
    await page.keyboard.press("Enter");
    await expectSentAndEchoed(board, "/compact-handoff 收尾", "compact-handoff", "已加载技能");
  });
});

const ListScrollSchema = z.object({
  scrollTop: z.number(), left: z.number(), right: z.number(), top: z.number(), bottom: z.number(), visible: z.array(z.number()),
});

/** The option list's own scrolling layer: how far it is scrolled, where it sits, and which options are fully inside it. */
async function readListScroll(page: Page): Promise<z.infer<typeof ListScrollSchema>> {
  await settleFrames(page);
  return ListScrollSchema.parse(await page.evaluate(`(() => {
    const listbox = Array.from(document.querySelectorAll('[role="listbox"]')).find((el) => el.checkVisibility());
    if (listbox === undefined) throw new Error("no visible listbox");
    const options = Array.from(listbox.querySelectorAll('[role="option"]'));
    let scroller = null;
    for (let el = options[0] ?? listbox; el !== null && el !== document.body && scroller === null; el = el.parentElement) {
      const style = getComputedStyle(el);
      if ((style.overflowY === "auto" || style.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 1) scroller = el;
    }
    if (scroller === null) throw new Error("the option list does not scroll");
    const r = scroller.getBoundingClientRect();
    const visible = options.flatMap((o, i) => { const b = o.getBoundingClientRect(); return b.top >= r.top - 0.5 && b.bottom <= r.bottom + 0.5 ? [i] : []; });
    return { scrollTop: scroller.scrollTop, left: r.left, right: r.right, top: r.top, bottom: r.bottom, visible };
  })()`));
}

async function raiseSoftKeyboard(page: Page, visibleHeight: number): Promise<void> {
  await page.evaluate(`(() => {
    const vv = window.visualViewport;
    if (vv === null || vv === undefined) throw new Error("window.visualViewport is missing");
    Object.defineProperty(vv, "height", { configurable: true, get: () => ${String(visibleHeight)} });
    Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })()`);
  await settleFrames(page);
}

const OverflowSchema = z.object({ pageWidth: z.number(), viewportWidth: z.number(), listOverflowX: z.boolean() });

async function expectPanelAboveKeyboardNoSideScroll(page: Page, label: string): Promise<void> {
  const geometry = await readPickerGeometry(page);
  expect.soft(geometry.panel.top, `${label}：列表上沿在屏幕里`).toBeGreaterThanOrEqual(-0.5);
  expect.soft(geometry.panel.bottom, `${label}：列表下沿（${geometry.panel.bottom.toFixed(1)}px）不钻到键盘后面`).toBeLessThanOrEqual(KEYBOARD_VISIBLE_HEIGHT + 0.5);
  expect.soft([geometry.panel.left >= -0.5, geometry.panel.right <= 390.5], `${label}：列表左右都在屏幕里`).toEqual([true, true]);
  const overflow = OverflowSchema.parse(await page.evaluate(`(() => {
    const listbox = Array.from(document.querySelectorAll('[role="listbox"]')).find((el) => el.checkVisibility());
    return { pageWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), viewportWidth: window.innerWidth,
      listOverflowX: listbox !== undefined && listbox.scrollWidth > listbox.clientWidth + 1 };
  })()`));
  expect.soft(overflow.pageWidth, `${label}：页面没有横向滚动`).toBeLessThanOrEqual(overflow.viewportWidth);
  expect.soft(overflow.listOverflowX, `${label}：列表没有横向滚动`).toBe(false);
}

it("#1173 手机（390×844 触屏）：软键盘弹起后 56 条候选浮在键盘上方、不横滚，手指滑动列表再点选，筛选后点选发出并显示 Loaded skill", async () => {
  const mobile = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, locale: "en" };
  await withAgyBoard(mobile, AGY_COMMANDS, async (board) => {
    const { page } = board;
    await page.getByTestId("composer-textarea").tap();
    await raiseSoftKeyboard(page, KEYBOARD_VISIBLE_HEIGHT);
    await page.keyboard.type("/");
    await commandList(page).waitFor({ state: "visible" });
    await expect.poll(() => listedNames(page), { message: "敲 / 后列出全部 56 条", timeout: 3_000 }).toHaveLength(AGY_COMMANDS.length);
    await expectPanelAboveKeyboardNoSideScroll(page, "键盘弹起、列表刚打开");

    const before = await readListScroll(page);
    const centerX = (before.left + before.right) / 2;
    await dispatchRealTouchSwipe(page, { fromX: centerX, fromY: before.bottom - 12, toX: centerX, toY: before.top + 12, steps: 12 });
    const after = await readListScroll(page);
    expect(after.scrollTop, "手指上滑后列表往下滚了").toBeGreaterThan(before.scrollTop);
    const revealed = Math.max(...after.visible);
    expect(revealed, "滑动后露出原先看不到的候选").toBeGreaterThan(Math.max(...before.visible));
    const revealedName = (await readOptions(page, COMMAND_NAMES)).options[revealed]?.name ?? "?";
    await page.getByRole("option").nth(revealed).tap();
    await commandList(page).waitFor({ state: "hidden" });
    expect((await readComposer(page)).value, "手指点选后填进输入框").toBe(`/${revealedName} `);

    await openListWith(page, "/ch");
    await expect.poll(() => listedNames(page), { message: "手机上 /ch 同样筛出 compact-handoff", timeout: 3_000 }).toContain("compact-handoff");
    await expectPanelAboveKeyboardNoSideScroll(page, "键盘弹起、筛选之后");
    await page.getByRole("option").filter({ hasText: "/compact-handoff" }).first().tap();
    await commandList(page).waitFor({ state: "hidden" });
    await page.keyboard.type("wrap up");
    await page.getByTestId("composer-send-button").tap();
    await expectSentAndEchoed(board, "/compact-handoff wrap up", "compact-handoff", "Loaded skill");
  });
});
