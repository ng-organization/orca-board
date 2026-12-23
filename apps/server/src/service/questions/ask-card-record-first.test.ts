import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  QuestionIdSchema,
  type PendingQuestion,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { ObservedQuestionTracker } from "../question-observed-keys.ts";

const RECORD_ID = QuestionIdSchema.parse("q:obs_m1_t1");
const SCREEN_ID = QuestionIdSchema.parse("q:obs_m1_t1_0123456789abcdef");

function cardOf(id: PendingQuestion["id"], askedAt: string): PendingQuestion {
  return {
    id, questionNumber: 1, source: "observed", answerableOnBoard: true, kind: "ask_user",
    agentId: AgentIdSchema.parse("m1:t1"), agentName: "hand-started", provider: "claude_code",
    machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: ProjectIdSchema.parse("local:m1:0123456789abcdef"),
    projectName: "demo", isWorkerRole: false, askedAt,
    askUser: { items: [{ question: "合到哪个分支？", multiSelect: false, allowFreeText: false, options: [{ label: "main" }, { label: "release" }] }] },
  };
}

function trackerHoldingRecordCard(): ObservedQuestionTracker {
  const tracker = new ObservedQuestionTracker();
  tracker.applyCollected({ items: [cardOf(RECORD_ID, "2026-12-23T09:16:12.000Z")], readOnlyIds: new Map(), answerableById: new Map() });
  return tracker;
}

function idsAfterScreenRead(tracker: ObservedQuestionTracker, askedAt: string, recordUnreadable: boolean): readonly string[] {
  return tracker.applyCollected({
    items: [cardOf(SCREEN_ID, askedAt)], readOnlyIds: new Map(), answerableById: new Map(),
    extractionUnavailableIds: new Set(recordUnreadable ? [RECORD_ID] : []),
    screenCards: new Map([[SCREEN_ID, { statusText: null }]]),
  }).map((question) => question.id);
}

it("记录一时读不到：沿用记录里那张卡，不换成从屏幕认出来的，编号不跳", () => {
  expect(idsAfterScreenRead(trackerHoldingRecordCard(), "2026-12-23T09:16:12.000Z", true)).toEqual([RECORD_ID]);
});

it("记录读得到、或者已经是另一次等待：用从屏幕认出来的卡", () => {
  expect(idsAfterScreenRead(trackerHoldingRecordCard(), "2026-12-23T09:16:12.000Z", false)).toEqual([SCREEN_ID]);
  expect(idsAfterScreenRead(trackerHoldingRecordCard(), "2026-12-23T09:17:44.000Z", true)).toEqual([SCREEN_ID]);
});
