import {
  AgentIdSchema, LOCAL_MACHINE_CODE, ProjectIdSchema, QuestionIdSchema,
  type AgentId, type AgentSummary, type ProjectSummary, type QuestionId,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createAlertQuestionLookup, type AlertQuestionLookup } from "./alert-question-lookup.ts";
import { createAlertRuleEngine } from "./alert-rule-engine.ts";

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const PROJECT: ProjectSummary = { kind: "local", id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo" };
const FIRST_STOP = "2026-12-23T09:00:00.000Z";
const SECOND_STOP = "2026-12-23T09:05:00.000Z";
const OLD_ID = QuestionIdSchema.parse("q:obs_m1_t1_0123456789abcdef");
const NEW_ID = QuestionIdSchema.parse("q:obs_m1_t1_fedcba9876543210");
const HOLD_MS = 3_000;
const MERGE_MS = 3_000;

afterEach(() => { vi.useRealTimers(); });

function waitingSince(statusSince: string): AgentSummary {
  return {
    id: AGENT_ID, terminalId: AGENT_ID, machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT.id, name: "发布工人",
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", statusSince, activity: null, turnSeq: 1,
    status: "waiting", waitingKind: "approval",
  };
}

function working(): AgentSummary {
  return { ...waitingSince(FIRST_STOP), status: "working", waitingKind: null };
}

interface Scene {
  readonly lookup: AlertQuestionLookup;
  readonly read: (agentId: AgentId) => Promise<QuestionId | null>;
  readonly warn: ReturnType<typeof vi.fn>;
  /** 这个 AI 现在的样子。 */
  readonly show: (agent: AgentSummary) => void;
}

function createScene(read: Scene["read"], options: { readonly held?: QuestionId; readonly isPushWanted?: () => boolean } = {}): Scene {
  let current = waitingSince(FIRST_STOP);
  const warn = vi.fn();
  const reader = vi.fn(read);
  const lookup = createAlertQuestionLookup({
    questionService: { readPendingQuestionIdForAgent: reader, findPendingQuestionIdForAgent: () => options.held ?? null },
    logger: { ...createNoopLogger(), warn },
    getAgent: () => current,
    isPushWanted: options.isPushWanted ?? (() => true),
  });
  return { lookup, read: reader, warn, show: (agent) => { current = agent; } };
}

/** 真的提醒规则接上认题：返回每次推送那一刻手上的问题号。 */
function connectRules(scene: Scene) {
  const pushed: Array<QuestionId | null> = [];
  const engine = createAlertRuleEngine({
    presenceTracker: { getSuppressionState: () => ({ pushSuppressed: false, suppressUntilMs: null }) },
    onMergeWindowEntered: (agent) => { scene.lookup.begin(agent); },
    emitSseAlert: () => undefined,
    sendWebPush: () => { pushed.push(scene.lookup.findQuestionId(AGENT_ID)); },
    holdMs: { waiting: HOLD_MS }, mergeWindowMs: MERGE_MS,
  });
  const report = (agent: AgentSummary): void => {
    scene.show(agent);
    engine.onAgentUpserted({ project: PROJECT, agent });
  };
  return { pushed, report };
}

const flush = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };

it("认得出：记录比报「等你」晚 0.1 秒才写进去，推的时候照样带问题号，只读一次", async () => {
  vi.useFakeTimers();
  let written = false;
  const scene = createScene(() => Promise.resolve(written ? NEW_ID : null));
  const { pushed, report } = connectRules(scene);
  report(waitingSince(FIRST_STOP));
  await vi.advanceTimersByTimeAsync(100);
  written = true;
  await vi.advanceTimersByTimeAsync(HOLD_MS + MERGE_MS - 100);

  expect(pushed).toEqual([NEW_ID]);
  expect(scene.read).toHaveBeenCalledExactlyOnceWith(AGENT_ID);
});

it("闪一下就过的停顿不去读", async () => {
  vi.useFakeTimers();
  const scene = createScene(() => Promise.resolve(NEW_ID));
  const { pushed, report } = connectRules(scene);
  report(waitingSince(FIRST_STOP));
  await vi.advanceTimersByTimeAsync(HOLD_MS - 1);
  report(working());
  await vi.advanceTimersByTimeAsync(HOLD_MS + MERGE_MS);

  expect(scene.read).not.toHaveBeenCalled();
  expect(pushed).toEqual([]);
});

it.each([
  { what: "认不出", read: () => Promise.resolve(null), options: {}, reason: null },
  { what: "读记录出错", read: () => Promise.reject(new Error("record unreadable")), options: {}, reason: "record unreadable" },
  { what: "一读就抛错", read: () => { throw new Error("reader broke"); }, options: {}, reason: "reader broke" },
  { what: "查推送订阅出错", read: () => Promise.resolve(NEW_ID), options: { isPushWanted: () => { throw new Error("store closed"); } }, reason: "store closed" },
  { what: "一直卡住，名单里还有上一次的旧题", read: () => new Promise<null>(() => undefined), options: { held: OLD_ID }, reason: null },
])("$what：到点照推，不带问题号", async ({ read, options, reason }) => {
  vi.useFakeTimers();
  const scene = createScene(read, options);
  const { pushed, report } = connectRules(scene);
  report(waitingSince(FIRST_STOP));
  await vi.advanceTimersByTimeAsync(HOLD_MS + MERGE_MS - 1);
  expect(pushed).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);

  expect(pushed).toEqual([null]);
  expect(scene.warn.mock.calls).toEqual(reason === null ? [] : [["alerts_question_lookup_failed", { agentId: AGENT_ID, reason }]]);
});

it("停下后又动起来、再停下：上一次的结果晚到，不用到新提醒上", async () => {
  vi.useFakeTimers();
  const reads: Array<PromiseWithResolvers<QuestionId | null>> = [];
  const { lookup, show } = createScene(() => {
    const read = Promise.withResolvers<QuestionId | null>();
    reads.push(read);
    return read.promise;
  });
  lookup.begin(waitingSince(FIRST_STOP));
  show(working());
  expect(lookup.findQuestionId(AGENT_ID)).toBeNull();
  show(waitingSince(SECOND_STOP));
  lookup.begin(waitingSince(SECOND_STOP));
  reads[0]?.resolve(OLD_ID);
  await flush();
  expect(lookup.findQuestionId(AGENT_ID)).toBeNull();

  reads[1]?.resolve(NEW_ID);
  await flush();
  expect(lookup.findQuestionId(AGENT_ID)).toBe(NEW_ID);
});

it("认好以后没报干活、直接换了一次等待：旧结果作废", async () => {
  vi.useFakeTimers();
  const { lookup, show } = createScene(() => Promise.resolve(OLD_ID));
  lookup.begin(waitingSince(FIRST_STOP));
  await flush();
  expect(lookup.findQuestionId(AGENT_ID)).toBe(OLD_ID);

  show(waitingSince(SECOND_STOP));
  expect(lookup.findQuestionId(AGENT_ID)).toBeNull();
});

it("钩子登记的问题推的时候现查：读记录卡住也带得上", () => {
  const hookId = QuestionIdSchema.parse("q:aaa111222333");
  const { lookup } = createScene(() => new Promise<null>(() => undefined), { held: hookId });
  lookup.begin(waitingSince(FIRST_STOP));

  expect(lookup.findQuestionId(AGENT_ID)).toBe(hookId);
});

it("没有手机要收推送时不去读；后台关了以后不再读，晚到的错误也不当告警报", async () => {
  vi.useFakeTimers();
  const unwanted = createScene(() => Promise.resolve(NEW_ID), { isPushWanted: () => false });
  unwanted.lookup.begin(waitingSince(FIRST_STOP));
  expect(unwanted.read).not.toHaveBeenCalled();

  const stuck = Promise.withResolvers<null>();
  const { lookup, read, warn } = createScene(() => stuck.promise);
  lookup.begin(waitingSince(FIRST_STOP));
  lookup.close();
  stuck.reject(new Error("closed"));
  await flush();
  lookup.begin(waitingSince(SECOND_STOP));

  expect(read).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalled();
});
