import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  AI_AGENT_ID,
  AI_QUESTION_ID,
  getQuestions,
  keyTrailSince,
  waitForAnswerableAsk,
  waitForSettledTrail,
  withManualClaude,
  type ManualClaudeSpec,
} from "./board-observed-claude-ask-1058-test-fixture.ts";
import { postAnswer } from "./board-observed-question-keys-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #1058 AC-3（ps 偶发失败时的容错与零误按键）。后台定位手动起的 AI 的对话文件要查进程树（`ps -eo pid=,ppid=,comm=`），
// 机器负载高时这一步会超时抛错或暂时什么都找不到。测试往真实后台注入可切换的会话定位（含缓存复查失效）：
// ① 同一等待周期内看板已经认出这道可答的选择题以后，定位开始失败、后台确实读不出对话内容：列表轮询不得 500，
//    题不能被冲掉或降级成只读，点提交照样读屏核对并送出所选项；
// ② 后台还没认过这道题、定位一直失败时直接交答案：一个键都不能按，并返回说得清的失败（不是笼统的内部错误，
//    也不是谎称题已撤回/找不到）。

const OPTIONS = [
  { label: "main（主干）", description: "直接合入主干，今晚随 nightly 发布" },
  { label: "release-2026-12", description: "发到 12 月发布分支，先给 QA 验证" },
  { label: "先不合，开草稿 PR", description: "只推分支、开草稿 PR，等你看过再说" },
] as const;
const QUESTION = "这次修复要合到哪个分支？";
const PICK = { kind: "ask_user", answers: [{ question: QUESTION, selectedLabels: ["release-2026-12"] }] } as const;

const SPEC: ManualClaudeSpec = {
  name: "claude-nightly-fix",
  firstUserMessage: "nightly 构建挂了，查一下原因并修好，修完合到合适的分支。",
  ask: {
    transcript: ["❯ nightly 构建挂了，查一下原因并修好，修完合到合适的分支。", "", "⏺ 已经修好；合之前跟你确认一下目标分支。"],
    header: "目标分支", question: QUESTION, options: OPTIONS, multiSelect: false, cursor: 0,
  },
};

const ErrorBodySchema = z.object({ code: z.string() }).catch({ code: "<no error code>" });
const ConversationPageSchema = z.object({ mode: z.string(), blocks: z.array(z.unknown()) });

async function readConversationState(server: RunningServer): Promise<{ readonly status: number; readonly mode: string | null; readonly blockCount: number }> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents/${encodeURIComponent(AI_AGENT_ID)}/conversation`, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
  });
  const parsed = ConversationPageSchema.safeParse(parseJson(await res.text(), z.unknown()));
  return {
    status: res.status,
    mode: parsed.success ? parsed.data.mode : null,
    blockCount: parsed.success ? parsed.data.blocks.length : 0,
  };
}

const FLAKY_MODES = [
  { mode: "ps_error", label: "查进程树抛错（ps 超时）" },
  { mode: "empty", label: "暂时找不到对话文件" },
] as const;

it.each(FLAKY_MODES)("#1058 AC-3（已认出题目后 ps 偶发失败，答题卡不被冲掉、提交照样成功）：看板认出可答的选择题后会话定位开始「$label」、后台确实读不到对话内容，列表轮询两次都 200 且题仍是 ask_user、answerableOnBoard: true，随后提交 200 且终端选中「release-2026-12」", async ({ mode }) => {
  await withManualClaude(SPEC, { boardDistDir: "" }, async (board) => {
    const questionId = await waitForAnswerableAsk(board.server);
    expect(await readConversationState(board.server), "前提：切换前后台读得到对话内容").toMatchObject({ status: 200, mode: "conversation" });

    board.setLocateMode(mode);
    const unreadable = await readConversationState(board.server);
    expect(unreadable.mode, "切到失败模式后后台确实读不到对话内容").not.toBe("conversation");
    expect(unreadable.blockCount, "失败模式下后台拿不到任何对话块").toBe(0);

    for (const round of [1, 2]) {
      const listed = await getQuestions(board.server);
      expect(listed.status, `定位失败后第 ${String(round)} 次列表轮询不返回 500`).toBe(200);
      expect(listed.questions.find((q) => q.agentId === AI_AGENT_ID), `第 ${String(round)} 次轮询这道题还在、没被降级成只读`)
        .toMatchObject({ id: questionId, kind: "ask_user", answerableOnBoard: true });
    }
    const mark = board.calls().length;
    const reply = await postAnswer(board.server, board.boardToken, questionId, PICK);
    expect(reply.status, `定位失败期间提交照样成功；后台回的是 ${JSON.stringify(reply.body)}`).toBe(200);
    const trail = await waitForSettledTrail(board, mark);
    expect(trail.readsBeforeKeys, "按键前照样读屏核对").toBeGreaterThan(0);
    expect(board.terminal.outcome(), "终端选中的正是交办人点的「release-2026-12」").toEqual({ kind: "answered", labels: ["release-2026-12"] });
    expect(board.terminal.strayKeys(), "没有多余的键").toEqual([]);
  });
});

it("#1058 AC-3（首次认题尚未缓存时 ps 失败，后台 0 次按键并明确报错）：后台从没认出过这道题、会话定位一直抛 ps 超时，直接 POST /api/questions/q:obs_m1_t1/answer：返回 >= 400 且是说得清的错误码（不是 INTERNAL_ERROR、不是 QUESTION_NOT_FOUND），terminal.keys 0 次", async () => {
  await withManualClaude(SPEC, { boardDistDir: "", locateMode: "ps_error" }, async (board) => {
    const mark = board.calls().length;
    const reply = await postAnswer(board.server, board.boardToken, AI_QUESTION_ID, PICK);
    const trail = keyTrailSince(board.calls(), mark);
    expect(reply.status, `认不出题时作答被拒；后台回的是 ${JSON.stringify(reply.body)}`).toBeGreaterThanOrEqual(400);
    const { code } = ErrorBodySchema.parse(reply.body);
    expect(code, "不是笼统的「内部发生未预期错误」，要说得清卡在认题这一步").not.toBe("INTERNAL_ERROR");
    expect(code, "题其实还在等，不能谎称题已撤回/找不到").not.toBe("QUESTION_NOT_FOUND");
    expect(trail.keyCalls, "认不出题时一个键都没按（terminal.keys 0 次）").toBe(0);
    expect(trail.textSends, "也没有往终端粘贴文字").toBe(0);
    expect(board.terminal.outcome(), "终端里没有任何选项被选中").toBeNull();
  });
});
