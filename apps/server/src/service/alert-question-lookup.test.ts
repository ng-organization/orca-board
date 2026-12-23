import {
  AgentIdSchema, LOCAL_MACHINE_CODE, ProjectIdSchema, QuestionIdSchema,
  type AgentSummary, type ListQuestionsOutput, type PendingQuestion, type QuestionId,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createAlertQuestionLookup } from "./alert-question-lookup.ts";

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const PROJECT_ID = ProjectIdSchema.parse("local:m1:0123456789abcdef");
const FIRST_STOP = "2026-12-23T09:00:00.000Z";
const SECOND_STOP = "2026-12-23T09:05:00.000Z";
const OLD_ID = QuestionIdSchema.parse("q:obs_m1_t1_0123456789abcdef");
const NEW_ID = QuestionIdSchema.parse("q:obs_m1_t1_fedcba9876543210");

function waitingSince(statusSince: string): AgentSummary {
  return {
    id: AGENT_ID, terminalId: AGENT_ID, machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_ID, name: "发布工人",
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", statusSince, activity: null, turnSeq: 1,
    status: "waiting", waitingKind: "answer",
  };
}

function working(): AgentSummary {
  return { ...waitingSince(FIRST_STOP), status: "working", waitingKind: null };
}

function listOf(id: QuestionId, answerableOnBoard = true): ListQuestionsOutput {
  const question: PendingQuestion = {
    id, questionNumber: 1, source: "observed", answerableOnBoard, kind: "ask_user", agentId: AGENT_ID, agentName: "发布工人",
    provider: "claude_code", machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_ID, projectName: "demo",
    isWorkerRole: false, askedAt: FIRST_STOP,
    askUser: { items: [{ question: "今晚发？", multiSelect: false, allowFreeText: false, options: [{ label: "发" }, { label: "不发" }] }] },
  };
  return { serverTime: FIRST_STOP, totalCount: 1, questions: [question], groups: [] };
}

/** 每次读问题都由测试决定什么时候、以什么结果回来。 */
function createScene(options: { readonly cached?: QuestionId; readonly pushWanted?: boolean } = {}) {
  const reads: Array<PromiseWithResolvers<ListQuestionsOutput>> = [];
  const warn = vi.fn();
  const lookup = createAlertQuestionLookup({
    questionService: {
      listQuestions: () => {
        const read = Promise.withResolvers<ListQuestionsOutput>();
        reads.push(read);
        return read.promise;
      },
      findPendingQuestionIdForAgent: () => options.cached ?? null,
    },
    logger: { ...createNoopLogger(), warn },
    isPushWanted: () => options.pushWanted ?? true,
  });
  const settle = async (): Promise<void> => { await new Promise((resolve) => { setImmediate(resolve); }); };
  return { lookup, reads, warn, settle };
}

it("认得出：一停下就去读，读完就有问题号；同一次停下再报几遍也只读一次", async () => {
  const { lookup, reads, settle } = createScene();
  lookup.observe(waitingSince(FIRST_STOP));
  expect(reads).toHaveLength(1);
  reads[0]?.resolve(listOf(NEW_ID));
  await settle();
  lookup.observe({ ...waitingSince(FIRST_STOP), activity: "换了一句状态" });

  expect(lookup.findQuestionId(AGENT_ID)).toBe(NEW_ID);
  expect(reads).toHaveLength(1);
});

it("认不出：只有看板上答不了的那种占位卡，不带问题号", async () => {
  const { lookup, reads, settle } = createScene();
  lookup.observe(waitingSince(FIRST_STOP));
  reads[0]?.resolve(listOf(NEW_ID, false));
  await settle();

  expect(lookup.findQuestionId(AGENT_ID)).toBeNull();
});

it("出错：记一条日志，不带问题号，同一次停下不再重读", async () => {
  const { lookup, reads, warn, settle } = createScene();
  lookup.observe(waitingSince(FIRST_STOP));
  reads[0]?.reject(new Error("conversation unreadable"));
  await settle();
  lookup.observe(waitingSince(FIRST_STOP));

  expect(lookup.findQuestionId(AGENT_ID)).toBeNull();
  expect(warn).toHaveBeenCalledExactlyOnceWith("alerts_question_lookup_failed", { agentId: AGENT_ID, reason: "conversation unreadable" });
  expect(reads).toHaveLength(1);
});

it("一直卡住：马上答「没有」，也不拿名单里上一次认出来的旧题顶替", () => {
  const { lookup } = createScene({ cached: OLD_ID });
  lookup.observe(waitingSince(FIRST_STOP));

  expect(lookup.findQuestionId(AGENT_ID)).toBeNull();
});

it.each([
  { how: "中间干过活", between: [working()] },
  { how: "没报干活、直接换了一次等待", between: [] },
])("停下后又动起来（$how）：上一次的结果晚到也不用到新的一次上", async ({ between }) => {
  const { lookup, reads, settle } = createScene();
  lookup.observe(waitingSince(FIRST_STOP));
  for (const agent of between) lookup.observe(agent);
  lookup.observe(waitingSince(SECOND_STOP));
  reads[0]?.resolve(listOf(OLD_ID));
  await settle();
  expect(lookup.findQuestionId(AGENT_ID)).toBeNull();

  reads[1]?.resolve(listOf(NEW_ID));
  await settle();
  expect(lookup.findQuestionId(AGENT_ID)).toBe(NEW_ID);
});

it("钩子登记的问题后台随时知道：读记录卡住也带得上", () => {
  const hookId = QuestionIdSchema.parse("q:aaa111222333");
  const { lookup } = createScene({ cached: hookId });
  lookup.observe(waitingSince(FIRST_STOP));

  expect(lookup.findQuestionId(AGENT_ID)).toBe(hookId);
});

it("没有手机要收推送时不去读；后台关了以后不再读，晚到的错误也不当告警报", async () => {
  const unwanted = createScene({ pushWanted: false });
  unwanted.lookup.observe(waitingSince(FIRST_STOP));
  expect(unwanted.reads).toHaveLength(0);

  const { lookup, reads, warn, settle } = createScene();
  lookup.observe(waitingSince(FIRST_STOP));
  lookup.close();
  reads[0]?.reject(new Error("closed"));
  await settle();
  lookup.observe(waitingSince(SECOND_STOP));

  expect(reads).toHaveLength(1);
  expect(warn).not.toHaveBeenCalled();
});
