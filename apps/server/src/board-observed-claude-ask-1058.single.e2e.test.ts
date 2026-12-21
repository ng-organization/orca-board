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

// #1058 AC-1（端到端：手动起的 Claude 单题单选）。手动起的 Claude Code v2.1.326（没挂 orca run 钩子）弹出
// 带 header、3 个带 description 的选项的单题单选；终端画面是真机抓到的样子：选项下面是「4. Type something.」、
// 一条横线、横线下面的「5. Chat about this」，再是底栏提示。看板上点选（390×844 用手指 .tap()、1280×800 用鼠标）
// 并提交后：后台先读终端画面核对，再只按导航/选择键，按完再读一次画面确认题已过去；假终端最终选中的正是所选项，
// 「Type something.」「Chat about this」（选它 AI 就会收到「用户想先澄清这些问题」）和没点的选项绝不被送出。
// 不规定用方向键还是数字键，只看假终端最后选中了哪一项、有没有多余的键。

const OPTIONS = [
  { label: "main（主干）", description: "直接合入主干，今晚随 nightly 发布" },
  { label: "release-2026-12", description: "发到 12 月发布分支，先给 QA 验证" },
  { label: "先不合，开草稿 PR", description: "只推分支、开草稿 PR，等你看过再说" },
] as const;
const QUESTION = "这次修复要合到哪个分支？";
const AI_NAME = "claude-nightly-fix";
const SELECT_KEY = /^(?:up|down|enter|return|[1-3])$/iu;

function singleAsk(cursor: number): ManualClaudeSpec {
  const typed = "nightly 构建挂了，查一下原因并修好，修完合到合适的分支。";
  return {
    name: AI_NAME, firstUserMessage: typed,
    ask: {
      transcript: [`❯ ${typed}`, "", "⏺ 日志显示缓存目录过期，已经修好；合之前跟你确认一下目标分支。"],
      header: "目标分支", question: QUESTION, options: OPTIONS, multiSelect: false, cursor,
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

function expectExactlyPicked(board: ManualClaudeBoard, trail: KeyTrail, label: string): void {
  expect(trail.readsBeforeKeys, "按键前后台先读了这个终端的画面做核对").toBeGreaterThan(0);
  expect(trail.keyCalls, "后台向这个终端按了键").toBeGreaterThan(0);
  expect(trail.keys.filter((key) => !SELECT_KEY.test(key)), "只按了方向键、回车或 1–3 的选项数字，没有文字、Esc、4、5").toEqual([]);
  expect(trail.readsAfterKeys, "按完键后台又读了一次画面，确认题已过去").toBeGreaterThan(0);
  expect(trail.textSends, "没有往终端粘贴任何文字").toBe(0);
  expect(board.terminal.outcome(), `终端最终选中的正是交办人点的「${label}」，不是 Type something. 也不是 Chat about this`)
    .toEqual({ kind: "answered", labels: [label] });
  expect(board.terminal.strayKeys(), "选中以后没有多余的键落到终端里").toEqual([]);
}

it("#1058 AC-1（手动起的 Claude 单题单选，看板点选后 AI 收到的正是所选项）：390×844 触屏注入安全区、测 520px 软键盘高度，手指 .tap()「release-2026-12」并提交，假终端（带横线与 5. Chat about this 的真实画面）选中的正是第 2 项", async () => {
  await withManualClaude(singleAsk(0), { boardDistDir: boardDist?.distDir ?? "" }, async (board) => {
    await withBoardPage(board.server, "phone", async (page) => {
      const view = await openConversation(page, "phone", AI_AGENT_ID, AI_NAME);
      const card = view.getByTestId(`ask-user-dock-${await waitForAnswerableAsk(board.server)}`);
      await card.getByText("release-2026-12", { exact: true }).waitFor({ state: "visible" });
      await expectCardFitsPhone(page, card);

      const mark = board.calls().length;
      expect(await pickAndSubmit(page, "phone", card, ["release-2026-12"], "提交"), "看板提交答案成功").toBeLessThan(300);
      expectExactlyPicked(board, await waitForSettledTrail(board, mark), "release-2026-12");
      const after = await readLayout(view);
      expect(after.scrollWidth, "答完以后页面仍不横向溢出").toBeLessThanOrEqual(after.clientWidth + 1);
    });
  });
});

it("#1058 AC-1（手动起的 Claude 单题单选，看板点选后 AI 收到的正是所选项）：桌面 1280×800 鼠标点「main（主干）」并提交，终端光标事先停在横线下方的「❯ 5. Chat about this」，假终端选中的正是第 1 项、没有触发 Chat about this", async () => {
  await withManualClaude(singleAsk(4), { boardDistDir: boardDist?.distDir ?? "" }, async (board) => {
    await withBoardPage(board.server, "desktop", async (page) => {
      const view = await openConversation(page, "desktop", AI_AGENT_ID, AI_NAME);
      const card = view.getByTestId(`ask-user-dock-${await waitForAnswerableAsk(board.server)}`);
      await card.getByText("main（主干）", { exact: true }).waitFor({ state: "visible" });
      const mark = board.calls().length;
      expect(await pickAndSubmit(page, "desktop", card, ["main（主干）"], "提交"), "看板提交答案成功").toBeLessThan(300);
      expectExactlyPicked(board, await waitForSettledTrail(board, mark), "main（主干）");
      const after = await readLayout(view);
      expect(after.scrollWidth, "1280 宽下页面不横向溢出").toBeLessThanOrEqual(after.clientWidth + 1);
    });
  });
});

const CURSOR_CASES = [
  { start: "第 1 项", cursor: 0, pick: "先不合，开草稿 PR" },
  { start: "第 3 项（AC-5：不能假定光标在第 1 项）", cursor: 2, pick: "main（主干）" },
  { start: "「4. Type something.」", cursor: 3, pick: "main（主干）" },
  { start: "横线下方的「5. Chat about this」", cursor: 4, pick: "release-2026-12" },
] as const;

it.each(CURSOR_CASES)("#1058 AC-1 + AC-5（无论终端初始光标停在哪，后台照屏幕上的光标算按键）：经真实接口用看板凭证提交，光标初始停在$start，交「$pick」，假终端选中的正是它", async ({ cursor, pick }) => {
  await withManualClaude(singleAsk(cursor), { boardDistDir: "" }, async (board) => {
    const questionId = await waitForAnswerableAsk(board.server);
    const mark = board.calls().length;
    const reply = await postAnswer(board.server, board.boardToken, questionId, {
      kind: "ask_user", answers: [{ question: QUESTION, selectedLabels: [pick] }],
    });
    expect(reply.status, `作答成功；后台回的是 ${JSON.stringify(reply.body)}`).toBeLessThan(300);
    expectExactlyPicked(board, await waitForSettledTrail(board, mark), pick);
  });
});
