import type { Browser, Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBoardInto,
  listQuestions,
  withObservedBoard,
  type FakeAiSpec,
  type FakeCore,
  type ListedQuestion,
  type PromptOption,
} from "./board-observed-question-keys-test-fixture.ts";
import { claudeAskScreen, reportKeyPresses, type KeyPressReport } from "./board-observed-question-keys-screens-test-fixture.ts";
import {
  KEYBOARD_VISIBLE_PX,
  PHONE,
  SAFE_BOTTOM_PX,
  isAnswerPost,
  launchBoardBrowser,
  openConversation,
  press,
  readLayout,
  setVisibleHeight,
  withBoardPage,
  type BoardDevice,
} from "./board-observed-question-keys-page-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #764 验收 1：手动起的 Claude Code（没有钩子，后台只能从对话文件和终端画面认出这道题）弹出带选项的问题，
// 看板卡片上的选项能点（390×844 触屏用手指 .tap()，1280×800 桌面用鼠标）；后台先读终端画面核对，再只按
// 导航/选项键，按完再读一次画面确认题已过去；假 herdr-core 的终端最终选中的正是交办人点的那一项。
// 不规定按方向键还是数字键：假终端照 Claude Code 的规矩处理 up/down/enter/数字，只看最后选中哪一项。

const ASK_OPTIONS: readonly PromptOption[] = [
  { label: "main（主干）", description: "直接合入主干，今晚随 nightly 发布" },
  { label: "release-2026-12", description: "发到 12 月发布分支，先给 QA 验证" },
  { label: "先不合，开草稿 PR", description: "只推分支、开草稿 PR，等你看过再说" },
];
const ASK_QUESTION = "这次修复要合到哪个分支？";
const ASK_INTRO = "修复已经准备好了，合之前跟你确认一下目标分支。";

function askAi(cursor: number): FakeAiSpec {
  return {
    address: "t1", name: "claude-nightly-fix", pid: 76_401,
    status: { state: "blocked", kind: "question", app: "claude-code", msg: "Claude has a question" },
    conversation: [
      { type: "user", timestamp: "2026-12-18T08:00:01.000Z", message: { content: "nightly 构建挂了，查一下原因并修好，修完合到合适的分支。" } },
      { type: "assistant", timestamp: "2026-12-18T08:00:02.000Z", message: { content: [{ type: "text", text: `NIGHTLY_764：日志显示缓存目录过期。${ASK_INTRO}` }] } },
      {
        type: "assistant", timestamp: "2026-12-18T08:00:03.000Z",
        message: { content: [{ type: "tool_use", id: "toolu_764_ask", name: "AskUserQuestion", input: { questions: [{ question: ASK_QUESTION, header: "目标分支", multiSelect: false, options: ASK_OPTIONS }] } }] },
      },
    ],
    screen: claudeAskScreen({ intro: ASK_INTRO, header: "目标分支", question: ASK_QUESTION, options: ASK_OPTIONS, cursor }),
  };
}

let buildRoot = "";
let boardDist = "";
let browser: Browser | null = null;

beforeAll(async () => {
  buildRoot = mkdtempSync(join(tmpdir(), "orca-board-observed-keys-764-dist-"));
  boardDist = await buildBoardInto(buildRoot);
  browser = await launchBoardBrowser();
});

afterAll(async () => {
  if (browser !== null) await browser.close();
  if (buildRoot !== "") rmSync(buildRoot, { recursive: true, force: true });
});

function openBrowser(): Browser {
  if (browser === null) throw new Error("the browser did not start");
  return browser;
}

async function listedQuestionOf(server: RunningServer, agentId: string): Promise<ListedQuestion> {
  return vi.waitFor(async () => {
    const hit = (await listQuestions(server, server.ownerToken)).find((q) => q.agentId === agentId);
    if (hit === undefined) throw new Error(`no question listed for ${agentId}`);
    return hit;
  }, { timeout: 5_000, interval: 100 });
}

/** Picks `label` on the card and submits it (if the card has a separate submit button); returns the answer reply status. */
async function pickAndSubmit(page: Page, device: BoardDevice, dock: Locator, label: string): Promise<number> {
  const pickable = dock.getByRole("radio", { name: label }).or(dock.getByRole("button", { name: label })).or(dock.getByRole("option", { name: label }));
  expect(await pickable.count(), `卡片上的选项「${label}」是能点的控件，不是只读列表`).toBeGreaterThan(0);
  const answered = page.waitForResponse(isAnswerPost);
  await press(device, dock.getByText(label, { exact: true }));
  const submit = dock.getByRole("button", { name: "提交", exact: true });
  if ((await submit.count()) > 0) await press(device, submit);
  return (await answered).status();
}

/** Waits until the fake terminal took an option and the backend read the screen again after its last key. */
async function settledReport(core: FakeCore, mark: number, ai: FakeAiSpec): Promise<KeyPressReport> {
  return vi.waitFor(() => {
    const report = reportKeyPresses(core.calls(), mark, ai);
    if (core.outcome(ai.address) === null || report.readsAfterKeys === 0) throw new Error("the terminal has not settled yet");
    return report;
  }, { timeout: 5_000, interval: 50 });
}

function expectCheckedThenPressed(report: KeyPressReport, core: FakeCore, ai: FakeAiSpec, label: string, index: number): void {
  expect(report.readsBeforeKeys, "按键前后台先读了这个终端的画面（terminal.read）").toBeGreaterThan(0);
  expect(report.keyCalls.length, "后台向这个终端按了键（terminal.keys {terminal, keys}）").toBeGreaterThan(0);
  expect(report.unsafeKeys, "按的只有方向键、回车、数字这类导航/选项键，没有文字或 Esc").toEqual([]);
  expect(report.readsAfterKeys, "按完键后台又读了一次画面，确认题已过去").toBeGreaterThan(0);
  expect(report.keysElsewhere, "没有往别的终端按键").toBe(0);
  expect(report.textSends, "没有往任何终端粘贴文字（terminal.send）").toBe(0);
  expect(core.outcome(ai.address), `终端里最终选中的正是交办人点的「${label}」`).toEqual({ index, label, freeText: false });
  expect(core.strayKeys(ai.address), "选中以后没有多按的键落到终端里").toEqual([]);
  expect(core.typedText(ai.address), "终端没有收到任何文字").toEqual([]);
}

it("#764 验收 1（手动起的 AI 带选项问题在 390×844 触屏下可点，核对终端画面后按键且终端选中正确项）：注入安全区、测一次 520px 键盘高度，手指 .tap() 第 2 项并提交，假终端选中的正是第 2 项", async () => {
  const ai = askAi(0);
  await withObservedBoard([ai], boardDist, async ({ server, core }) => {
    await withBoardPage(openBrowser(), server, "phone", async (page) => {
      const view = await openConversation(page, "phone", "m1:t1", ai.name);
      const question = await listedQuestionOf(server, "m1:t1");
      expect(question.kind, "后台从对话文件认出的是带选项的问题").toBe("ask_user");
      const dock = view.getByTestId(`ask-user-dock-${question.id}`);
      await dock.getByText("release-2026-12", { exact: true }).waitFor({ state: "visible" });

      const resting = await readLayout(dock);
      expect(resting.scrollWidth, "390 宽下页面不横向溢出").toBeLessThanOrEqual(resting.clientWidth + 1);
      expect(resting.box.left, "卡片左沿在屏内").toBeGreaterThanOrEqual(-1);
      expect(resting.box.right, "卡片右沿不超出 390px").toBeLessThanOrEqual(PHONE.width + 1);
      expect(PHONE.height - resting.box.bottom, "卡片底边让出底部安全区（34px），且只让一次").toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
      expect(PHONE.height - resting.box.bottom, "卡片底边让出底部安全区（34px），且只让一次").toBeLessThan(SAFE_BOTTOM_PX * 2);
      expect(resting.smallTextInputs, "页面上没有字号小于 16px 的输入框（iOS 一点会整页放大）").toEqual([]);

      await setVisibleHeight(page, KEYBOARD_VISIBLE_PX);
      const keyboard = await readLayout(dock);
      expect(keyboard.box.top, "软键盘弹起（可视高 520px）时卡片顶边在可视区内").toBeGreaterThanOrEqual(-1);
      expect(keyboard.box.bottom, "软键盘弹起（可视高 520px）时卡片底边收在可视区内").toBeLessThanOrEqual(KEYBOARD_VISIBLE_PX + 1);
      expect(keyboard.scrollWidth, "软键盘弹起时不横向溢出").toBeLessThanOrEqual(keyboard.clientWidth + 1);
      await setVisibleHeight(page, PHONE.height);

      const mark = core.calls().length;
      const status = await pickAndSubmit(page, "phone", dock, "release-2026-12");
      expect(status, "看板提交答案成功").toBeLessThan(300);
      expectCheckedThenPressed(await settledReport(core, mark, ai), core, ai, "release-2026-12", 1);
      const after = await readLayout(view);
      expect(after.scrollWidth, "答完以后页面仍不横向溢出").toBeLessThanOrEqual(after.clientWidth + 1);
    });
  });
});

it("#764 验收 1（桌面 1280×800 鼠标点也可以；终端光标事先停在第 3 项，看板照屏幕上的光标算按键）：点第 1 项「main（主干）」，假终端选中的正是第 1 项", async () => {
  const ai = askAi(2);
  await withObservedBoard([ai], boardDist, async ({ server, core }) => {
    await withBoardPage(openBrowser(), server, "desktop", async (page) => {
      const view = await openConversation(page, "desktop", "m1:t1", ai.name);
      const question = await listedQuestionOf(server, "m1:t1");
      const dock = view.getByTestId(`ask-user-dock-${question.id}`);
      await dock.getByText("main（主干）", { exact: true }).waitFor({ state: "visible" });
      const mark = core.calls().length;
      const status = await pickAndSubmit(page, "desktop", dock, "main（主干）");
      expect(status, "看板提交答案成功").toBeLessThan(300);
      expectCheckedThenPressed(await settledReport(core, mark, ai), core, ai, "main（主干）", 0);
      const after = await readLayout(view);
      expect(after.scrollWidth, "1280 宽下页面不横向溢出").toBeLessThanOrEqual(after.clientWidth + 1);
    });
  });
});
