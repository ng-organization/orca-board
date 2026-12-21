import { afterAll, beforeAll, expect, it } from "vitest";
import type { ResolvedBoardDist } from "./board-browser-test-fixture.ts";
import { expectCardFitsPhone, pickAndSubmit } from "./board-observed-claude-ask-1058-page-test-fixture.ts";
import {
  AI_AGENT_ID,
  waitForAnswerableAsk,
  waitForSettledTrail,
  withManualClaude,
  type KeyTrail,
  type ManualClaudeBoard,
  type ManualClaudeSpec,
} from "./board-observed-claude-ask-1058-test-fixture.ts";
import { openConversation, readLayout, withBoardPage } from "./board-observed-question-keys-page-test-fixture.ts";
import { postAnswer, resolveObservedBoardDist } from "./board-observed-question-keys-test-fixture.ts";

// #1058 AC-2（端到端：手动起的 Claude 单题多选）。终端画面是真机抓到的 Claude Code v2.1.326 多选：顶栏
// 「←  ☐ 检查项  ✔ Submit  →」、三个带 [ ] 和 description 的选项、「4. [ ] Type something」、下面一行没有数字编号的
// 「Submit」（光标移上去是「❯    Submit」）、横线、横线下面的「5. Chat about this」。假终端照真机的规矩：上下键在这 6 个
// 位置间移动，空格切换勾选，只有在无编号 Submit 行按回车才把勾上的选项送出。看板勾选（390×844 用手指 .tap()、
// 1280×800 用鼠标）并提交后，终端最终送出的正是所勾选的集合：没勾的、事先勾着但交办人没选的、Type something、
// Chat about this 都不会被送出。

const OPTIONS = [
  { label: "类型检查", description: "运行 tsc --noEmit，确认类型都对得上" },
  { label: "代码规范", description: "运行 eslint，含 sonarjs 复杂度规则" },
  { label: "端到端（E2E）", description: "起无头浏览器跑看板 e2e，约 6 分钟" },
] as const;
const QUESTION = "合并前跑哪些检查？";
const AI_NAME = "claude-merge-checks";
const TOGGLE_KEY = /^(?:up|down|space|enter|return)$/iu;

function multiAsk(cursor: number, ticked: readonly number[]): ManualClaudeSpec {
  const typed = "改完了就准备合并，合之前问我要跑哪些检查。";
  return {
    name: AI_NAME, firstUserMessage: typed,
    ask: {
      transcript: [`❯ ${typed}`, "", "⏺ 改动已经提交到分支 fix/1058，合并前确认一下要跑的检查。"],
      header: "检查项", question: QUESTION, options: OPTIONS, multiSelect: true, cursor, ticked,
    },
  };
}

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

function expectExactlyTicked(board: ManualClaudeBoard, trail: KeyTrail, labels: readonly string[]): void {
  expect(trail.readsBeforeKeys, "按键前后台先读了这个终端的画面做核对").toBeGreaterThan(0);
  expect(trail.keyCalls, "后台向这个终端按了键").toBeGreaterThan(0);
  expect(trail.keys.filter((key) => !TOGGLE_KEY.test(key)), "只按了上下键、空格、回车，没有文字、数字或 Esc").toEqual([]);
  expect(trail.readsAfterKeys, "按完键后台又读了一次画面，确认题已过去").toBeGreaterThan(0);
  expect(trail.textSends, "没有往终端粘贴任何文字").toBe(0);
  expect(board.terminal.outcome(), `终端在无编号 Submit 行送出的正是交办人勾的 ${JSON.stringify(labels)}`)
    .toEqual({ kind: "answered", labels });
  expect(board.terminal.strayKeys(), "没有落空或多余的键（比如在选项上按回车、在 Submit 行按空格）").toEqual([]);
}

it("#1058 AC-2（手动起的 Claude 单题多选，看板勾选后 AI 收到的正是所勾选项）：390×844 触屏注入安全区、测 520px 软键盘高度，手指 .tap() 勾「类型检查」「端到端（E2E）」并提交，假终端送出的正是这两项", async () => {
  await withManualClaude(multiAsk(0, []), { boardDistDir: boardDist?.distDir ?? "" }, async (board) => {
    await withBoardPage(board.server, "phone", async (page) => {
      const view = await openConversation(page, "phone", AI_AGENT_ID, AI_NAME);
      const card = view.getByTestId(`ask-user-dock-${await waitForAnswerableAsk(board.server)}`);
      await card.getByText("端到端（E2E）", { exact: true }).waitFor({ state: "visible" });
      await expectCardFitsPhone(page, card);

      const mark = board.calls().length;
      const status = await pickAndSubmit(page, "phone", card, ["类型检查", "端到端（E2E）"], "提交");
      expect(status, "看板提交答案成功").toBeLessThan(300);
      expectExactlyTicked(board, await waitForSettledTrail(board, mark), ["类型检查", "端到端（E2E）"]);
      const after = await readLayout(view);
      expect(after.scrollWidth, "答完以后页面仍不横向溢出").toBeLessThanOrEqual(after.clientWidth + 1);
    });
  });
});

it("#1058 AC-2（手动起的 Claude 单题多选，看板勾选后 AI 收到的正是所勾选项）：桌面 1280×800 鼠标只勾「类型检查」并提交；终端里「代码规范」事先被勾上、光标停在「❯ 5. Chat about this」，假终端送出的只有「类型检查」", async () => {
  await withManualClaude(multiAsk(5, [1]), { boardDistDir: boardDist?.distDir ?? "" }, async (board) => {
    await withBoardPage(board.server, "desktop", async (page) => {
      const view = await openConversation(page, "desktop", AI_AGENT_ID, AI_NAME);
      const card = view.getByTestId(`ask-user-dock-${await waitForAnswerableAsk(board.server)}`);
      await card.getByText("类型检查", { exact: true }).waitFor({ state: "visible" });
      const mark = board.calls().length;
      expect(await pickAndSubmit(page, "desktop", card, ["类型检查"], "提交"), "看板提交答案成功").toBeLessThan(300);
      expectExactlyTicked(board, await waitForSettledTrail(board, mark), ["类型检查"]);
      const after = await readLayout(view);
      expect(after.scrollWidth, "1280 宽下页面不横向溢出").toBeLessThanOrEqual(after.clientWidth + 1);
    });
  });
});

const START_CASES = [
  { start: "光标停在第 3 项、什么都没勾", cursor: 2, ticked: [], pick: ["代码规范", "端到端（E2E）"] },
  { start: "光标停在无编号的「❯    Submit」行、「类型检查」事先勾着", cursor: 4, ticked: [0], pick: ["端到端（E2E）"] },
  { start: "光标停在「❯ 5. Chat about this」、第 1 和第 3 项事先勾着", cursor: 5, ticked: [0, 2], pick: ["代码规范"] },
  { start: "光标停在「4. [ ] Type something」、「代码规范」事先勾着", cursor: 3, ticked: [1], pick: ["类型检查", "代码规范", "端到端（E2E）"] },
] as const;

it.each(START_CASES)("#1058 AC-2 + AC-5（多选按屏幕上的光标与勾选状态算按键，只在无编号 Submit 行回车）：经真实接口用看板凭证提交，$start，交 $pick，假终端送出的正是这个集合", async ({ cursor, ticked, pick }) => {
  await withManualClaude(multiAsk(cursor, ticked), { boardDistDir: "" }, async (board) => {
    const questionId = await waitForAnswerableAsk(board.server);
    const mark = board.calls().length;
    const reply = await postAnswer(board.server, board.boardToken, questionId, {
      kind: "ask_user", answers: [{ question: QUESTION, selectedLabels: [...pick] }],
    });
    expect(reply.status, `作答成功；后台回的是 ${JSON.stringify(reply.body)}`).toBeLessThan(300);
    expectExactlyTicked(board, await waitForSettledTrail(board, mark), pick);
  });
});
