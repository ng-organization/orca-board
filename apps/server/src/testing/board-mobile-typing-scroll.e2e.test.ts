import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CDPSession, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects, withBoardBrowserContext } from "../board-browser-test-fixture.ts";
import { CLAUDE_AGENT_ID, PICKER_COMMANDS, fakeHcSource, freshLoginUrl, startBoardServer } from "../board-composer-slash-picker-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import type { RunningServer } from "../index.ts";

// 手机上键盘弹出后打字，背后的对话不许自己跳。只量人看得到的：同一条消息在屏幕上的位置、最新一条离输入框上沿多远。
//
// 键盘的可见区域变化照 iOS 27.3 模拟器里真 Safari、真软键盘录到的两种先后顺序重放：
// - push-with-resize（英文键盘）：visualViewport 变矮的同时 iOS 已把页面往上推、innerHeight 也变矮；网页把页面推回来；
//   键盘停稳后 innerHeight 悄悄变回原值，一个事件都不发。随后敲的第一个字让对话往下掉了整整一个键盘的高度。
// - push-after-resize（拼音键盘）：先只有 visualViewport 变矮，过一会 iOS 才推页面、innerHeight 才变矮，对话在键盘弹出时就掉下去了。
// - 候选词栏出现时可见高度再少 27px。
// 「主屏幕独立窗口」没能在模拟器里录到，用同样的顺序，外加 innerHeight 一直等于可见高度的情形（#672 遇到过）。
//
// 真机核对项（这里测不了，iPhone Safari 和主屏幕应用各核一遍）：点输入框、用拼音打三行字、删掉、发送，背后内容全程不跳；
// 键盘开着时往上翻一小段再打字，看的那一行不动；候选词栏展开收起、切换中英文键盘时不跳。
const MOBILE = { width: 390, height: 844 } as const, DESKTOP = { width: 1280, height: 800 } as const;
const KEYBOARD_VISIBLE_PX = 520, CANDIDATE_BAR_PX = 27, HUGGING_MAX_PX = 40, MULTILINE_GROWTH_PX = 40, TOLERANCE_PX = 1;
const SCROLL_UP_PX = 200, FAR_UP_PX = 1_500, DESKTOP_UP_PX = 800, BACK_TO_BOTTOM_PX = 1_000, STROKE_MAX_PX = 280;
const SESSION_ID = "sess-typing-scroll";
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const PASTE_TEXT = "**结论。**后文不加空格，第一行。\n第二行：全角标点「引号」、（括号）。\n第三行中英混排 iPhone Safari。\n第四行收尾。";

/** 拼音组字的中间态和最后上屏的字；连着打完有好几行。 */
const PHRASES: readonly { readonly drafts: readonly string[]; readonly commit: string }[] = [
  { drafts: ["l", "lian", "lian xu", "lian xu shu ru"], commit: "连续输入多行中文，背后的对话都应该" },
  { drafts: ["d", "dai zai", "dai zai yuan"], commit: "待在原处；输入框长高时，只让出长高的" },
  { drafts: ["n", "na yi", "na yi dian"], commit: "那一点，「最新一条」仍贴着 composer 上沿，" },
  { drafts: ["b", "bu xu", "bu xu tiao"], commit: "不许往下跳，也不许往上窜。" },
];

interface PhoneOptions { readonly standalone?: boolean; readonly innerHeightTracksVisible?: boolean }
interface TypingBoard { readonly page: Page; readonly cdp: CDPSession }

const PositionSchema = z.object({ mark: z.number(), composerTop: z.number(), latestGap: z.number(), maxMark: z.number() });
type Position = z.infer<typeof PositionSchema>;

let rootDir = "", server: RunningServer | null = null;

function conversationJsonl(): string {
  const tail = "第二段写长一点，包含「引号」、顿号、English 混排与 `scrollTop` 代码片段：当人在手机上连续输入多行中文，背后的对话都应待在原处。";
  const reply = (n: number): string => `**结论。**后文紧跟着写不加空格（第 ${String(n)} 条）：键盘弹起以后，对话内容整体上移，最新一条仍然贴着输入框上沿。\n\n${tail}`;
  const line = (type: string, i: number, second: string, content: unknown): string =>
    `${JSON.stringify({ type, timestamp: `2026-12-21T09:${String(i).padStart(2, "0")}:${second}.000Z`, message: { content } })}\n`;
  return [...Array(14).keys()].map((i) => line("user", i, "01", `第 ${String(i + 1)} 问：打字的时候背后会不会跳？`) + line("assistant", i, "02", [{ type: "text", text: reply(i + 1) }])).join("");
}

beforeAll(async () => {
  rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-board-typing-scroll-")));
  const workDir = join(rootDir, "demo-repo"), configDir = join(rootDir, "orca-home", "config");
  for (const dir of [workDir, configDir]) mkdirSync(dir, { recursive: true });
  const bornMs = Date.parse("2026-12-21T08:59:00.000Z");
  const hcBin = join(rootDir, "fake-hc-typing-scroll"), convFile = join(rootDir, `${SESSION_ID}.jsonl`), tailscaleBin = join(rootDir, "fake-tailscale"), tailscaleCalls = `${tailscaleBin}-calls.log`;
  writeFileSync(hcBin, fakeHcSource([{
    address: "t1", name: "typing-claude", labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: bornMs, status_ms: bornMs + 1_000, title: "", turn: 1, reported: true, pid: process.pid, status: { state: "done", app: "claude-code" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  }]), "utf8");
  writeFileSync(convFile, conversationJsonl(), "utf8");
  // 后台启动就会去问 tailscale；给它一个只答「没在运行」、并记下每次调用的假命令，别碰这台机器上真的那份。
  writeFileSync(tailscaleBin, `#!/bin/sh\necho "$*" >> '${tailscaleCalls}'\necho '{"BackendState":"Stopped"}'\n`, { encoding: "utf8", mode: 0o755 });
  writeFileSync(join(configDir, "config.toml"), `[tailscale]\nbin = ${JSON.stringify(tailscaleBin)}\n`, "utf8");
  server = await startBoardServer(rootDir, { hcBin, convFile, sessionId: SESSION_ID, hcSession: "isolated-typing-scroll-e2e" });
  await vi.waitFor(() => { expect(readFileSync(tailscaleCalls, "utf8"), "后台问的是假 tailscale").toContain("status --json"); }, { timeout: 10_000 });
});

afterAll(async () => {
  if (server !== null) await server.stop();
  if (rootDir !== "") rmSync(rootDir, { recursive: true, force: true });
});

async function withTypingBoard(viewport: typeof MOBILE | typeof DESKTOP, phone: PhoneOptions | null, run: (board: TypingBoard) => Promise<void>): Promise<void> {
  const running = server;
  if (running === null) throw new Error("board server not started");
  await withBoardBrowserContext({ viewport: { ...viewport }, locale: "zh-CN", hasTouch: phone !== null, isMobile: phone !== null }, async (context) => {
    await context.route((url) => url.pathname.endsWith("/slash-commands"), (route) => route.fulfill({ json: { supported: true, commands: PICKER_COMMANDS, fetchedAt: "2026-12-21T09:00:00.000Z" } }));
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const cdp = await context.newCDPSession(page);
    if (phone?.standalone === true) await applyStandaloneStyles(page);
    await page.goto(await freshLoginUrl(running));
    await expandCollapsedProjects(page);
    await page.getByTestId(`agent-open-${CLAUDE_AGENT_ID}`).filter({ visible: true }).first().click();
    await page.getByTestId("conversation-scroll").getByText("（第 14 条）").waitFor({ state: "visible" });
    if (phone !== null) await installPhoneViewport(page, phone.innerHeightTracksVisible === true);
    await settle(page);
    await run({ page, cdp });
  });
}

/** Chromium 模拟不了 display-mode：把样式表里「独立窗口」的条件换成恒真，让 100vh 那一套规则真的生效。 */
async function applyStandaloneStyles(page: Page): Promise<void> {
  await page.route((url) => url.pathname.endsWith(".css"), async (route) => {
    const response = await route.fetch(), css = await response.text();
    await route.fulfill({ response, body: css.replaceAll(/\(display-mode:\s*standalone\)/gu, "(min-width: 0px)") });
  });
}

/** 把 visualViewport、innerHeight、scrollY 换成可控的；网页调 window.scrollTo 把页面推回来时，跟 iOS 一样下一帧补发滚动事件。 */
async function installPhoneViewport(page: Page, innerHeightTracksVisible: boolean): Promise<void> {
  await page.evaluate(`(() => {
    const vv = window.visualViewport, full = window.innerHeight;
    const st = { height: full, pushed: 0, inner: full };
    const define = (target, name, get) => Object.defineProperty(target, name, { configurable: true, get });
    define(vv, "height", () => st.height); define(vv, "offsetTop", () => st.pushed); define(vv, "pageTop", () => st.pushed);
    define(window, "innerHeight", () => st.inner); define(window, "scrollY", () => st.pushed); define(window, "pageYOffset", () => st.pushed);
    const scrollEvents = () => { document.dispatchEvent(new Event("scroll", { bubbles: true })); vv.dispatchEvent(new Event("scroll")); };
    window.scrollTo = () => { if (st.pushed === 0) return; st.pushed = 0; requestAnimationFrame(scrollEvents); };
    const frames = async (n) => { for (let i = 0; i < n; i += 1) await new Promise((done) => requestAnimationFrame(done)); };
    window.__phone = {
      open: async (visible, order) => {
        st.height = visible;
        if (order === "push-with-resize") { st.pushed = full - visible; st.inner = visible; vv.dispatchEvent(new Event("resize")); }
        else { vv.dispatchEvent(new Event("resize")); await frames(4); st.pushed = full - visible; st.inner = visible; scrollEvents(); }
        await frames(5);
        if (!${String(innerHeightTracksVisible)}) st.inner = full;
      },
      resize: (visible) => { st.height = visible; if (${String(innerHeightTracksVisible)} || visible === full) st.inner = visible; vv.dispatchEvent(new Event("resize")); },
    };
  })()`);
}

async function settle(page: Page): Promise<void> {
  await settleFrames(page);
  await settleFrames(page);
}

async function openKeyboard(page: Page, order: "push-with-resize" | "push-after-resize" = "push-with-resize"): Promise<void> {
  await page.getByTestId("composer-textarea").tap();
  await page.evaluate(`window.__phone.open(${String(KEYBOARD_VISIBLE_PX)}, ${JSON.stringify(order)})`);
  await settle(page);
}

async function resizeVisible(page: Page, visiblePx: number): Promise<void> {
  await page.evaluate(`window.__phone.resize(${String(visiblePx)})`);
  await settle(page);
}

/** 手指滑动对话；正数往上翻（看旧的），负数往下。远的分几下滑；松手前停一停，不带惯性。GitHub 的机器上 synthesizeScrollGesture 滑不动，所以逐点派触摸事件。 */
async function swipe({ page, cdp }: TypingBoard, distancePx: number): Promise<void> {
  const strokes = Math.ceil(Math.abs(distancePx) / STROKE_MAX_PX), fromY = distancePx > 0 ? 120 : 400;
  for (let stroke = 0; stroke < strokes; stroke += 1) {
    for (let step = 0; step <= 4; step += 1) {
      await cdp.send("Input.dispatchTouchEvent", { type: step === 0 ? "touchStart" : "touchMove", touchPoints: [{ x: 190, y: Math.round(fromY + (distancePx / strokes) * (step / 4)), id: 1 }] });
    }
    await settle(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await settle(page);
}

/** 收起键盘、翻上去再回到底（免得受上一个动作的结果牵连），重新弹出键盘；停在底部或往上翻 upPx，返回这时的位置当基准。 */
async function rearm(board: TypingBoard, upPx: number): Promise<Position> {
  const { page } = board;
  await page.getByTestId("composer-textarea").blur();
  await resizeVisible(page, MOBILE.height);
  for (const distancePx of [SCROLL_UP_PX, -BACK_TO_BOTTOM_PX]) await swipe(board, distancePx);
  await openKeyboard(page);
  return startPosition(board, upPx);
}

function expectHugging(at: Position, label: string): void {
  expect(at.latestGap, `${label}：最新一条露在输入框上沿之上`).toBeGreaterThanOrEqual(0);
  expect(at.latestGap, `${label}：最新一条贴着输入框上沿`).toBeLessThanOrEqual(HUGGING_MAX_PX);
}

async function startPosition(board: TypingBoard, upPx: number): Promise<Position> {
  const hugging = await readPosition(board.page, true);
  expectHugging(hugging, "键盘弹出停稳后");
  if (upPx === 0) return hugging;
  await swipe(board, upPx);
  const scrolled = await readPosition(board.page, true);
  expect(Math.abs(hugging.latestGap - scrolled.latestGap - upPx), `前提：真的往上翻了约 ${String(upPx)}px`).toBeLessThan(upPx / 2);
  return scrolled;
}

/** remark 为真时，重新认准对话区正中的那条消息，并从头逐帧记它最低到过哪里。 */
async function readPosition(page: Page, remark = false): Promise<Position> {
  await settle(page);
  return PositionSchema.parse(await page.evaluate(`(() => {
    const scroller = document.querySelector('[data-testid="conversation-scroll"]'), composer = document.querySelector('[data-testid="message-composer"]');
    const items = [...document.querySelector('[data-testid="conversation-blocks"]').children].filter((c) => c.getBoundingClientRect().height > 0);
    const blocks = [...scroller.querySelectorAll("[data-block-id]")], box = scroller.getBoundingClientRect();
    if (${String(remark)}) {
      const middle = (box.top + box.bottom) / 2;
      const el = blocks.find((b) => b.getBoundingClientRect().bottom >= middle);
      const track = { el, max: el.getBoundingClientRect().top };
      window.__track = track;
      const loop = () => { if (window.__track !== track) return; track.max = Math.max(track.max, el.getBoundingClientRect().top); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    }
    const track = window.__track, composerTop = composer.getBoundingClientRect().top;
    if (!track.el.isConnected) throw new Error("tracked message was replaced");
    return { mark: track.el.getBoundingClientRect().top, composerTop, latestGap: composerTop - items[items.length - 1].getBoundingClientRect().bottom, maxMark: track.max };
  })()`));
}

/** 贴底：最新一条仍贴着输入框上沿，同一条消息只上移输入框长高的那一点；翻上去了：同一条消息原地不动。 */
async function expectSteady(page: Page, base: Position, upPx: number, label: string): Promise<void> {
  const now = await readPosition(page);
  const movedUp = base.mark - now.mark, grown = base.composerTop - now.composerTop;
  if (upPx > 0) {
    expect.soft(Math.abs(movedUp), `${label}：翻上去看旧内容时，同一条消息的位置不变（上移 ${movedUp.toFixed(1)}px）`).toBeLessThanOrEqual(TOLERANCE_PX);
    return;
  }
  expect.soft(movedUp, `${label}：同一条消息不许往下掉（上移 ${movedUp.toFixed(1)}px，输入框长高 ${grown.toFixed(1)}px）`).toBeGreaterThanOrEqual(Math.min(0, grown) - TOLERANCE_PX);
  expect.soft(movedUp, `${label}：同一条消息上移不超过输入框长高的 ${grown.toFixed(1)}px`).toBeLessThanOrEqual(Math.max(0, grown) + TOLERANCE_PX);
  expect.soft(Math.abs(now.latestGap - base.latestGap), `${label}：最新一条仍贴着输入框上沿（离上沿 ${now.latestGap.toFixed(1)}px，原来 ${base.latestGap.toFixed(1)}px）`).toBeLessThanOrEqual(TOLERANCE_PX);
}

async function expectSteadyAcrossResize(page: Page, visiblePx: number, upPx: number, label: string): Promise<void> {
  const before = await readPosition(page, true);
  await resizeVisible(page, visiblePx);
  await expectSteady(page, before, upPx, label);
}

async function typeChinese(board: TypingBoard, base: Position, upPx: number, phrases: typeof PHRASES, label: string): Promise<void> {
  const { page, cdp } = board;
  for (const { drafts, commit } of phrases) {
    for (const draft of drafts) {
      await cdp.send("Input.imeSetComposition", { text: draft, selectionStart: draft.length, selectionEnd: draft.length });
      await expectSteady(page, base, upPx, `${label}，组字「${draft}」`);
    }
    await cdp.send("Input.insertText", { text: commit });
    await expectSteady(page, base, upPx, `${label}，上屏「${commit.slice(0, 6)}…」`);
  }
  expect.soft((await readPosition(page)).maxMark, `${label}：全程没有一帧往下跳`).toBeLessThanOrEqual(base.mark + TOLERANCE_PX);
}

const composerGrowth = async (page: Page, base: Position): Promise<number> => base.composerTop - (await readPosition(page)).composerTop;

it.each(["push-with-resize", "push-after-resize"] as const)("贴着底部，键盘弹出停稳后连续输入多行中文（含组字）：对话不往下跳，最新一条仍贴着输入框（%s）", async (order) => {
  await withTypingBoard(MOBILE, {}, async (board) => {
    await openKeyboard(board.page, order);
    const base = await startPosition(board, 0);
    await typeChinese(board, base, 0, PHRASES, "贴底打字");
    expect(await composerGrowth(board.page, base), "前提：输入框真的长高了好几行").toBeGreaterThan(MULTILINE_GROWTH_PX);
  });
});

it("翻上去看旧内容（只翻一小段、翻到中间）时连续输入多行中文：正在看的那条消息原地不动", async () => {
  await withTypingBoard(MOBILE, {}, async (board) => {
    for (const upPx of [SCROLL_UP_PX, FAR_UP_PX]) {
      const base = await rearm(board, upPx);
      await typeChinese(board, base, upPx, PHRASES, `往上翻 ${String(upPx)}px 打字`);
      expect(await composerGrowth(board.page, base), "前提：输入框真的长高了好几行").toBeGreaterThan(MULTILINE_GROWTH_PX);
      await board.page.getByTestId("composer-textarea").fill("");
    }
  });
});

it("键盘开着时候选词栏出现又收起，之后接着打字：贴底的仍贴底，翻上去的不动", async () => {
  await withTypingBoard(MOBILE, {}, async (board) => {
    for (const upPx of [0, SCROLL_UP_PX]) {
      await rearm(board, upPx);
      for (const [label, visiblePx] of [["候选词栏出现", KEYBOARD_VISIBLE_PX - CANDIDATE_BAR_PX], ["候选词栏收起", KEYBOARD_VISIBLE_PX]] as const) {
        await expectSteadyAcrossResize(board.page, visiblePx, upPx, label);
        await typeChinese(board, await readPosition(board.page, true), upPx, PHRASES.slice(0, 2), `${label}后打字`);
      }
      expect(await board.page.getByTestId("composer-textarea").inputValue(), "前提：两轮字都真的打进了输入框").toBe(PHRASES.slice(0, 2).map((p) => p.commit).join("").repeat(2));
      await board.page.getByTestId("composer-textarea").fill("");
    }
  });
});

it.each([
  { upPx: 0, where: "贴底", expected: "最新一条仍贴着输入框" }, { upPx: SCROLL_UP_PX, where: "翻上去", expected: "正在看的那条消息原地不动" },
])("$where：粘贴多行、删字、技能面板开合、附件条出现和去掉，$expected", async ({ upPx, where }) => {
  await withTypingBoard(MOBILE, {}, async (board) => {
    const { page } = board, textarea = page.getByTestId("composer-textarea"), panel = page.getByRole("listbox"), strip = page.getByTestId("composer-image-strip");
    await page.evaluate(`Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: () => Promise.resolve(${JSON.stringify(PASTE_TEXT)}) } })`);
    let base = await rearm(board, upPx);
    const steady = (what: string): Promise<void> => expectSteady(page, base, upPx, `${where}，${what}`);
    await page.getByRole("button", { name: "粘贴剪贴板内容" }).tap();
    await expect.poll(() => textarea.inputValue()).toBe(PASTE_TEXT);
    await steady("粘贴多行");
    expect(await composerGrowth(page, base), "前提：输入框真的长高了好几行").toBeGreaterThan(MULTILINE_GROWTH_PX);

    base = await rearm(board, upPx);
    await page.evaluate("document.activeElement.setSelectionRange(9999, 9999)");
    for (let i = 0; i < PASTE_TEXT.length; i += 1) await page.keyboard.press("Backspace");
    expect(await textarea.inputValue(), "前提：字真的删光了").toBe("");
    await steady("删字");

    base = await rearm(board, upPx);
    await page.keyboard.insertText("/");
    await panel.waitFor({ state: "visible" });
    await steady("技能面板打开");
    await page.keyboard.press("Backspace");
    await panel.waitFor({ state: "hidden" });
    await steady("技能面板关上");

    base = await rearm(board, upPx);
    await page.getByTestId("composer-image-input").setInputFiles({ name: "截图.png", mimeType: "image/png", buffer: TINY_PNG });
    await strip.waitFor({ state: "visible" });
    await steady("附件条出现");
    await strip.getByRole("button").last().tap();
    await strip.waitFor({ state: "hidden" });
    await steady("附件条去掉");
  });
});

it("打完字发送：输入框清空后，滚到最新一条并贴着输入框上沿", async () => {
  await withTypingBoard(MOBILE, {}, async (board) => {
    await rearm(board, 0);
    await board.page.keyboard.insertText(PASTE_TEXT);
    await board.page.getByTestId("composer-send-button").tap();
    await expect.poll(() => board.page.getByTestId("composer-textarea").inputValue()).toBe("");
    expectHugging(await readPosition(board.page), "发送后清空输入框");
  });
});

it.each([
  { innerHeightTracksVisible: false, how: "键盘停稳后悄悄变回原值" }, { innerHeightTracksVisible: true, how: "一直等于可见高度" },
])("主屏幕独立窗口（innerHeight $how）贴着底部输入多行中文：对话不往下跳，最新一条仍贴着输入框", async ({ innerHeightTracksVisible }) => {
  await withTypingBoard(MOBILE, { standalone: true, innerHeightTracksVisible }, async (board) => {
    expect(await board.page.evaluate(`[...document.styleSheets].some((s) => [...s.cssRules].some((r) => r.media?.mediaText.startsWith("(min-width: 0px)")))`), "前提：独立窗口样式已生效").toBe(true);
    await openKeyboard(board.page);
    const base = await startPosition(board, 0);
    await typeChinese(board, base, 0, PHRASES.slice(0, 2), "独立窗口贴底打字");
    await expectSteadyAcrossResize(board.page, KEYBOARD_VISIBLE_PX - CANDIDATE_BAR_PX, 0, "独立窗口候选词栏出现");
    await typeChinese(board, await readPosition(board.page, true), 0, PHRASES.slice(2), "独立窗口候选词栏出现后打字");
  });
});

it("电脑宽度用键盘输入多行：贴底的仍贴底，翻上去的不动（防退化）", async () => {
  await withTypingBoard(DESKTOP, null, async (board) => {
    const { page } = board;
    for (const upPx of [0, DESKTOP_UP_PX]) {
      await page.getByTestId("composer-textarea").click();
      const start = await readPosition(page, true);
      await page.getByTestId("conversation-scroll").hover();
      await page.mouse.wheel(0, -upPx);
      await expect.poll(async () => (await readPosition(page)).latestGap, { message: "前提：滚轮翻到位" }).toBeLessThanOrEqual(start.latestGap - upPx + TOLERANCE_PX);
      const base = await readPosition(page, true);
      for (const { commit } of PHRASES) {
        await page.keyboard.insertText(commit);
        await page.keyboard.press("Shift+Enter");
        await expectSteady(page, base, upPx, `电脑上输入「${commit.slice(0, 6)}…」`);
      }
      expect(await composerGrowth(page, base), "前提：输入框真的长高了好几行").toBeGreaterThan(MULTILINE_GROWTH_PX);
      await page.getByTestId("composer-textarea").fill("");
    }
  });
});
