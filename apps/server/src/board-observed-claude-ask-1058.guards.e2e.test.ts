import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { ResolvedBoardDist } from "./board-browser-test-fixture.ts";
import { pickAndSubmit } from "./board-observed-claude-ask-1058-page-test-fixture.ts";
import {
  AI_AGENT_ID,
  keyTrailSince,
  waitForAnswerableAsk,
  withManualClaude,
  type ManualClaudeBoard,
  type ManualClaudeSpec,
} from "./board-observed-claude-ask-1058-test-fixture.ts";
import type { CursorMarks } from "./board-observed-claude-ask-1058-terminal-test-fixture.ts";
import { PHONE, openConversation, readLayout, withBoardPage } from "./board-observed-question-keys-page-test-fixture.ts";
import { postAnswer, resolveObservedBoardDist } from "./board-observed-question-keys-test-fixture.ts";

// #1058 AC-5 两道埋错守卫。画面一律照真机 v2.1.326：单选底部有横线和「5. Chat about this」，多选多一行无编号 Submit。
// 光标核对：画面上找不到 ❯，或一屏同时出现两个 ❯，后台只读不按、作答被拒；把画面改回正常的一个 ❯ 后再交同一个答案，
//   这回能选对，说明前面没按是被核对拦下的，不是本来就按不了。光标起点不在第 1 项的情形放在 single / multi 两个文件里。
// 按完复读：终端卡死（键送到了、画面纹丝不动）或按完再读画面读不出来，后台都得报失败，而且按完以后确实又读过画面；
//   手机看板上要出现一条「键可能已经按下去、结果没法确认、去终端看一眼」的红条，不能像答成功那样把卡片收掉了事。

const SINGLE = {
  header: "发布时间", question: "nightly 修好后什么时候发布？", multiSelect: false,
  options: [
    { label: "今晚 22:00", description: "跟定时任务一起发，影响面最小" },
    { label: "明早 9 点", description: "等 QA 早班确认后再发，周末不发" },
    { label: "先不发（hold）", description: "只合进主干，发布时间另行通知" },
  ],
} as const;
const MULTI = {
  header: "通知渠道", question: "发布以后通知哪些地方？", multiSelect: true,
  options: [
    { label: "飞书群", description: "发到 #release 群并 @值班同学" },
    { label: "邮件日报", description: "附在明早 9 点的日报里" },
    { label: "GitHub Release", description: "写 Release Notes，附变更清单" },
  ],
} as const;
const AI_NAME = "claude-guarded";

function manual(ask: typeof SINGLE | typeof MULTI, cursor: number): ManualClaudeSpec {
  const typed = "修好以后问我下一步怎么走。";
  return { name: AI_NAME, firstUserMessage: typed, ask: { ...ask, transcript: [`❯ ${typed}`, "", "⏺ 修好了，下一步需要你定。"], cursor } };
}

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

async function answerOnce(board: ManualClaudeBoard, questionId: string, question: string, labels: readonly string[]) {
  const mark = board.calls().length;
  const reply = await postAnswer(board.server, board.boardToken, questionId, { kind: "ask_user", answers: [{ question, selectedLabels: [...labels] }] });
  return { reply, trail: keyTrailSince(board.calls(), mark) };
}

const CURSOR_CASES = [
  { kind: "单选", ask: SINGLE, cursor: 2, pick: ["今晚 22:00"] },
  { kind: "多选", ask: MULTI, cursor: 4, pick: ["邮件日报"] },
] as const;
const BAD_MARKS: readonly { readonly marks: CursorMarks; readonly label: string }[] = [
  { marks: "none", label: "画面上找不到 ❯" },
  { marks: "two", label: "一屏有两个 ❯" },
];

it.each(CURSOR_CASES)("#1058 AC-5（光标核对）：「$kind」题画面上找不到 ❯ 或一屏有两个 ❯ 时，后台只读不按、作答被拒；画面改回一个 ❯ 后同一答案选中 $pick", async ({ ask, cursor, pick }) => {
  await withManualClaude(manual(ask, cursor), { boardDistDir: "" }, async (board) => {
    const questionId = await waitForAnswerableAsk(board.server);
    for (const bad of BAD_MARKS) {
      board.terminal.drawCursor(bad.marks);
      const { reply, trail } = await answerOnce(board, questionId, ask.question, pick);
      expect(reply.status, `${bad.label}：后台拒绝作答`).toBeGreaterThanOrEqual(400);
      expect(trail.readsBeforeKeys, `${bad.label}：后台读了终端画面`).toBeGreaterThan(0);
      expect(trail.keyCalls, `${bad.label}：0 次 terminal.keys`).toBe(0);
      expect(board.terminal.outcome(), `${bad.label}：终端里什么都没选中`).toBeNull();
    }
    board.terminal.drawCursor("one");
    const { reply } = await answerOnce(board, questionId, ask.question, pick);
    expect(reply.status, `对照：画面正常时作答成功；后台回的是 ${JSON.stringify(reply.body)}`).toBeLessThan(300);
    expect(board.terminal.outcome(), "对照：终端选中的正是所选项").toEqual({ kind: "answered", labels: pick });
    expect(board.terminal.strayKeys(), "对照：没有多余的键").toEqual([]);
  });
});

const REREAD_CASES = [
  { kind: "单选", ask: SINGLE, pick: ["明早 9 点"], how: "终端卡死，按完画面纹丝不动", breakIt: (b: ManualClaudeBoard) => { b.freezeTerminal(); } },
  { kind: "多选", ask: MULTI, pick: ["飞书群", "GitHub Release"], how: "终端卡死，按完画面纹丝不动", breakIt: (b: ManualClaudeBoard) => { b.freezeTerminal(); } },
  { kind: "单选", ask: SINGLE, pick: ["今晚 22:00"], how: "按完以后再读画面读不出来", breakIt: (b: ManualClaudeBoard) => { b.failReadsAfterKeys(); } },
] as const;

it.each(REREAD_CASES)("#1058 AC-5（按完复读）：「$kind」题遇到「$how」，键已送到终端、按完也又读过画面，这次作答仍须报失败", async ({ ask, pick, breakIt }) => {
  await withManualClaude(manual(ask, 0), { boardDistDir: "" }, async (board) => {
    const questionId = await waitForAnswerableAsk(board.server);
    breakIt(board);
    const { reply, trail } = await answerOnce(board, questionId, ask.question, pick);
    expect(trail.keyCalls, `键确实发到了终端；后台回的是 ${JSON.stringify(reply.body)}`).toBeGreaterThan(0);
    expect(trail.readsAfterKeys, "按完键后台又读了画面确认").toBeGreaterThan(0);
    expect(reply.status, "确认不了题已过去时不能报成功").toBeGreaterThanOrEqual(400);
  });
});

it("#1058 AC-5（按完复读·看板红条）：手机 390×844 用手指点「明早 9 点」再点提交，终端卡死：卡片处出现说明键可能已按下、结果没法确认、请去终端核对的红条，不说成没按键，页面也不横向溢出", async () => {
  await withManualClaude(manual(SINGLE, 0), { boardDistDir: boardDist?.distDir ?? "" }, async (board) => {
    await withBoardPage(board.server, "phone", async (page) => {
      const view = await openConversation(page, "phone", AI_AGENT_ID, AI_NAME);
      const card = view.getByTestId(`ask-user-dock-${await waitForAnswerableAsk(board.server)}`);
      await card.getByText("明早 9 点", { exact: true }).waitFor({ state: "visible" });
      board.freezeTerminal();
      const mark = board.calls().length;
      expect(await pickAndSubmit(page, "phone", card, ["明早 9 点"], "提交"), "后台没有把这次作答报成成功").toBeGreaterThanOrEqual(400);
      expect(keyTrailSince(board.calls(), mark).keyCalls, "键确实发到了终端").toBeGreaterThan(0);

      const banner = view.getByTestId("questions-feedback-banner");
      const text = await vi.waitFor(async () => {
        const shown = (await banner.filter({ visible: true }).first().innerText()).trim();
        if (!/按键/u.test(shown)) throw new Error(`no post-key warning yet: ${shown}`);
        return shown;
      }, { timeout: 5_000, interval: 100 });
      expect(text, "告警说明按键已经（可能）发出").toMatch(/按键[^，。]{0,4}(?:已|可能)[^，。]{0,4}发出|已发出/u);
      expect(text, "告警引导去看终端画面").toMatch(/终端/u);
      expect(text, "不能误报成「未发送任何按键」").not.toMatch(/未发送任何按键/u);
      const layout = await readLayout(banner.first());
      expect(layout.scrollWidth, "告警出来后页面不横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
      expect(layout.box.right, "告警右沿不超出 390px").toBeLessThanOrEqual(PHONE.width + 1);
    });
  });
});
