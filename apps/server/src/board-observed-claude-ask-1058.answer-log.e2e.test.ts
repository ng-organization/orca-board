import { expect, it } from "vitest";
import { z } from "zod";
import {
  AI_QUESTION_ID,
  waitForAnswerableAsk,
  withManualClaude,
  type ManualClaudeBoard,
  type ManualClaudeSpec,
  type RecordedOperation,
} from "./board-observed-claude-ask-1058-test-fixture.ts";
import { postAnswer } from "./board-observed-question-keys-test-fixture.ts";

// #1058 AC-4（操作日志留痕）。原先只有答成功才写操作日志，提交失败时操作日志里什么都没有，事后查不出卡在哪一步。
// 测试给真实后台传入记录用的 logger，看提交失败时 `logger.operation` 有没有留下这样一条：带这道题的 questionId、
// 带失败的步骤/原因（与接口返回的原因一致）、并能看出是否已经发过键（发键前失败与发键后失败在同一个是/否字段上相反）。
// 只看对外留下的操作记录，不规定事件名和字段名。

const QUESTION = "这次修复要合到哪个分支？";
const SPEC: ManualClaudeSpec = {
  name: "claude-nightly-fix",
  firstUserMessage: "nightly 构建挂了，查一下原因并修好，修完合到合适的分支。",
  ask: {
    transcript: ["❯ nightly 构建挂了，查一下原因并修好，修完合到合适的分支。", "", "⏺ 已经修好；合之前跟你确认一下目标分支。"],
    header: "目标分支", question: QUESTION, multiSelect: false, cursor: 0,
    options: [
      { label: "main（主干）", description: "直接合入主干，今晚随 nightly 发布" },
      { label: "release-2026-12", description: "发到 12 月发布分支，先给 QA 验证" },
      { label: "先不合，开草稿 PR", description: "只推分支、开草稿 PR，等你看过再说" },
    ],
  },
};
const PICK = { kind: "ask_user", answers: [{ question: QUESTION, selectedLabels: ["release-2026-12"] }] } as const;
const SUCCESS_ACTION = "observed_question_answered";

const ReplyErrorSchema = z.object({
  code: z.string(),
  data: z.object({ params: z.object({ reason: z.string() }).partial() }).partial().optional(),
}).catch({ code: "" });

/** The step / reason the answer reply names: `data.params.reason` when there is one, else the error code. */
function replyReason(body: unknown): string {
  const parsed = ReplyErrorSchema.parse(body);
  return parsed.data?.params?.reason ?? parsed.code;
}

/** Submits once and returns the reply with the operation-log records written while it ran. */
async function failOnce(board: ManualClaudeBoard, questionId: string) {
  const before = board.operations().length;
  const reply = await postAnswer(board.server, board.boardToken, questionId, PICK);
  return { reply, written: board.operations().slice(before) };
}

/** The last record written for this question that is not the success record. */
function failureRecord(written: readonly RecordedOperation[], label: string): RecordedOperation {
  const hit = written.filter((op) => op.action !== SUCCESS_ACTION && JSON.stringify(op.fields).includes(AI_QUESTION_ID)).at(-1);
  if (hit === undefined) throw new Error(`${label}: no operation-log record mentions ${AI_QUESTION_ID}; written: ${JSON.stringify(written)}`);
  return hit;
}

it("#1058 AC-4（提交失败时后台记录失败步骤/原因与是否已发键的操作日志）：发键前核对失败（屏上没有光标）与发键后确认失败（终端卡住）各提交一次，两次都写了带 questionId 与接口所报原因的操作日志，且有同一个是/否字段在前者为否、后者为是", async () => {
  await withManualClaude(SPEC, { boardDistDir: "" }, async (board) => {
    const questionId = await waitForAnswerableAsk(board.server);
    board.terminal.drawCursor("none");
    const pre = await failOnce(board, questionId);
    board.terminal.drawCursor("one");
    board.freezeTerminal();
    const post = await failOnce(board, questionId);
    expect(pre.reply.status, "发键前核对失败时作答被拒").toBeGreaterThanOrEqual(400);
    expect(post.reply.status, "发键后确认不了时作答被拒").toBeGreaterThanOrEqual(400);

    const preRecord = failureRecord(pre.written, "pre-key failure");
    const postRecord = failureRecord(post.written, "post-key failure");
    expect(JSON.stringify(preRecord.fields), "发键前失败的操作日志写明了失败原因（与接口所报一致）").toContain(replyReason(pre.reply.body));
    expect(JSON.stringify(postRecord.fields), "发键后失败的操作日志写明了失败原因（与接口所报一致）").toContain(replyReason(post.reply.body));
    const keysSentFlags = Object.keys(preRecord.fields).filter((key) => preRecord.fields[key] === false && postRecord.fields[key] === true);
    expect(keysSentFlags, `操作日志能看出是否已发键：发键前失败为否、发键后失败为是；pre=${JSON.stringify(preRecord)} post=${JSON.stringify(postRecord)}`)
      .not.toEqual([]);
  });
});

it("#1058 AC-4（提交失败时后台记录失败步骤/原因与是否已发键的操作日志）：认题这一步失败（后台没认过这道题、查进程树一直超时）时直接交答案，也写了带 questionId、失败原因、以及「未发键」（某个是/否字段为否）的操作日志", async () => {
  await withManualClaude(SPEC, { boardDistDir: "", locateMode: "ps_error" }, async (board) => {
    const { reply, written } = await failOnce(board, AI_QUESTION_ID);
    expect(reply.status, "认不出题时作答被拒").toBeGreaterThanOrEqual(400);
    const record = failureRecord(written, "recognition failure");
    expect(JSON.stringify(record.fields), "操作日志写明了失败原因（与接口所报一致）").toContain(replyReason(reply.body));
    expect(Object.values(record.fields), `操作日志能看出没有发键；record=${JSON.stringify(record)}`).toContain(false);
  });
});
