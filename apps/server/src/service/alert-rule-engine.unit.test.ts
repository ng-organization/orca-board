import {
  ProjectGroupSchema,
  type AgentSummary,
  type ProjectGroup,
  type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAlertPushPayload,
  computeAlertUnreadCounts,
  type AlertPushPayload,
  type AlertTriggeredDraft,
  type BuildAlertPushPayloadOptions,
  type PrivateTextField,
  type PrivateTextFilter,
} from "./alert-payload-builder.ts";
import {
  DEFAULT_PRESENCE_ACTIVE_WINDOW_MS,
  createAlertPresenceTracker,
  type AlertPresenceTracker,
  type AlertPresenceTrackerOptions,
  type AlertSuppressionState,
  type ReportAlertPresenceInput,
} from "./alert-presence-tracker.ts";
import {
  DEFAULT_ALERT_HOLD_MS,
  DEFAULT_ALERT_MERGE_WINDOW_MS,
  DEFAULT_ALERT_WORKING_RESET_MS,
  createAlertRuleEngine,
  type AlertPresenceReader,
  type AlertRuleEngine,
  type AlertRuleEngineOptions,
  type AlertSnapshotOptions,
  type AlertSnapshotReason,
} from "./alert-rule-engine.ts";
import {
  PROJECT_ORCA,
  PROJECT_TODO,
  T0,
  advanceTo,
  agentEntry,
} from "./alert-rule-engine-1002-test-fixture.ts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

function buildSnapshot(
  entries: readonly { readonly project: ProjectSummary; readonly agent: AgentSummary }[],
): ProjectGroup[] {
  const byProject = new Map<
    string,
    { readonly project: ProjectSummary; readonly agents: AgentSummary[] }
  >();
  for (const entry of entries) {
    const existing = byProject.get(entry.project.id) ?? {
      project: entry.project,
      agents: [],
    };
    existing.agents.push(entry.agent);
    byProject.set(entry.project.id, existing);
  }
  return [...byProject.values()].map(({ project, agents }) =>
    ProjectGroupSchema.parse({ ...project, agents }),
  );
}

const NEVER_SUPPRESSED: AlertPresenceReader = {
  getSuppressionState: () => ({ pushSuppressed: false, suppressUntilMs: null }),
};

describe("alert-presence-tracker unit", () => {
  it("supports custom activeWindowMs and ISO/numeric/future/invalid interactedAt", () => {
    const options: AlertPresenceTrackerOptions = { activeWindowMs: 10_000 };
    const tracker: AlertPresenceTracker = createAlertPresenceTracker(options);
    expect(DEFAULT_PRESENCE_ACTIVE_WINDOW_MS).toBe(120_000);

    const isoInput: ReportAlertPresenceInput = {
      deviceId: "dev:phone0001",
      visible: true,
      interactedAt: new Date(T0 - 4_000).toISOString(),
      nowMs: T0,
    };
    tracker.reportPresence(isoInput);
    const s1: AlertSuppressionState = tracker.getSuppressionState(T0);
    expect(s1).toEqual({ pushSuppressed: true, suppressUntilMs: T0 + 6_000 });

    tracker.reportPresence({
      deviceId: "dev:phone0001",
      visible: true,
      interactedAt: T0 + 99_000,
      nowMs: T0,
    });
    expect(tracker.getSuppressionState(T0)).toEqual({
      pushSuppressed: true,
      suppressUntilMs: T0 + 10_000,
    });

    tracker.reportPresence({
      deviceId: "dev:phone0001",
      visible: true,
      interactedAt: "not-a-timestamp",
      nowMs: T0 + 1_000,
    });
    expect(tracker.getSuppressionState(T0 + 1_000)).toEqual({
      pushSuppressed: true,
      suppressUntilMs: T0 + 11_000,
    });

    tracker.clearDevice("dev:phone0001");
    expect(tracker.getSuppressionState(T0 + 1_000)).toEqual({
      pushSuppressed: false,
      suppressUntilMs: null,
    });
  });

  it("evicts expired entries at exact activeWindowMs boundary", () => {
    const tracker = createAlertPresenceTracker();
    tracker.reportPresence({ deviceId: "dev:laptop001", visible: true, nowMs: T0 });
    expect(tracker.getSuppressionState(T0 + DEFAULT_PRESENCE_ACTIVE_WINDOW_MS)).toEqual({
      pushSuppressed: false,
      suppressUntilMs: null,
    });
  });
});

it("exports expected defaults and clears pending timers on close()", async () => {
  expect(DEFAULT_ALERT_HOLD_MS).toEqual({ waiting: 3_000, error: 1_500, new_reply: 1_500 });
  expect(DEFAULT_ALERT_MERGE_WINDOW_MS).toBe(3_000);
  expect(DEFAULT_ALERT_WORKING_RESET_MS).toBe(5_000);

  const sse: AlertTriggeredDraft[] = [];
  const pushes: AlertTriggeredDraft[] = [];
  const options: AlertRuleEngineOptions = {
    presenceTracker: NEVER_SUPPRESSED,
    emitSseAlert: (event) => sse.push(event),
    sendWebPush: (event) => pushes.push(event),
    holdMs: { waiting: 200, error: 100, new_reply: 100 },
    mergeWindowMs: 300,
    workingResetMs: 500,
  };
  const engine: AlertRuleEngine = createAlertRuleEngine(options);
  engine.onSnapshot(buildSnapshot([agentEntry("m1:t1", "idle")]));
  engine.onAgentUpserted(agentEntry("m1:t1", "waiting:login"));
  await advanceTo(100);
  engine.close();
  await advanceTo(10_000);
  expect(sse).toHaveLength(0);
  expect(pushes).toHaveLength(0);
});

it("cancels queued merge items when marked read or removed before flush", async () => {
  const sse: AlertTriggeredDraft[] = [];
  const engine = createAlertRuleEngine({
    presenceTracker: NEVER_SUPPRESSED,
    emitSseAlert: (event) => sse.push(event),
    sendWebPush: () => {},
  });
  engine.onSnapshot(
    buildSnapshot([agentEntry("m1:t1", "idle"), agentEntry("m1:t2", "idle")]),
  );
  engine.onAgentUpserted(agentEntry("m1:t1", "new_reply", { turnSeq: 2 }));
  engine.onAgentUpserted(agentEntry("m1:t2", "error", { turnSeq: 2 }));
  await advanceTo(2_000);
  engine.onAgentMarkedRead("m1:t1");
  engine.onAgentRemoved("m1:t2");
  await advanceTo(10_000);
  expect(sse).toHaveLength(0);
  engine.close();
});

it("treats advancing turnSeq on new_reply as a new entry when unlocked", async () => {
  const sse: AlertTriggeredDraft[] = [];
  const engine = createAlertRuleEngine({
    presenceTracker: NEVER_SUPPRESSED,
    emitSseAlert: (event) => sse.push(event),
    sendWebPush: () => {},
  });
  engine.onSnapshot(buildSnapshot([agentEntry("m1:t1", "new_reply", { turnSeq: 1 })]));
  engine.onAgentUpserted(agentEntry("m1:t1", "new_reply", { turnSeq: 2 }));
  await advanceTo(5_000);
  expect(sse).toHaveLength(1);
  expect(sse[0]?.severity).toBe("new_reply");
  engine.close();
});

it("builds English single payload and checks filter field tags", async () => {
  expect(computeAlertUnreadCounts([])).toEqual({
    total: 0,
    waiting: 0,
    error: 0,
    newReply: 0,
  });
  const fieldsSeen: PrivateTextField[] = [];
  const filter: PrivateTextFilter = (text, field) => {
    fieldsSeen.push(field);
    return text;
  };
  const options: BuildAlertPushPayloadOptions = {
    locale: "en",
    filterPrivateText: filter,
  };
  const payload: AlertPushPayload = await buildAlertPushPayload(
    {
      kind: "alert_triggered",
      tag: "agent:m1:t1",
      severity: "waiting",
      waitingKind: "login",
      merged: false,
      agentCount: 1,
      items: [
        {
          agentId: "m1:t1",
          agentName: "Claude",
          provider: "claude_code",
          projectId: PROJECT_ORCA.id,
          projectName: "orca-board",
          status: "waiting",
          waitingKind: "login",
          questionId: null,
        },
      ],
      unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
    },
    options,
  );
  expect(payload.body).toBe("Claude · orca-board · waiting for login");
  expect(payload.url).toBe("/?agentId=m1%3At1&focus=login");
  expect(fieldsSeen).toEqual(["agentName", "projectName"]);
});

it("builds English merged error payload and routes home", async () => {
  const payload = await buildAlertPushPayload(
    {
      kind: "alert_triggered",
      tag: "merged",
      severity: "error",
      waitingKind: null,
      merged: true,
      agentCount: 2,
      items: [
        {
          agentId: "m1:t1",
          agentName: "Claude",
          provider: "claude_code",
          projectId: PROJECT_ORCA.id,
          projectName: "orca-board",
          status: "error",
          waitingKind: null,
          questionId: null,
        },
        {
          agentId: "m1:t2",
          agentName: "agy",
          provider: "agy",
          projectId: PROJECT_TODO.id,
          projectName: "todo-hub",
          status: "new_reply",
          waitingKind: null,
          questionId: null,
        },
      ],
      unreadCounts: { total: 2, waiting: 0, error: 1, newReply: 1 },
    },
    { locale: "en" },
  );
  expect(payload.body).toBe("2 AIs error · orca-board 1, todo-hub 1");
  expect(payload.url).toBe("/");
});

it("handles waitingKind answer with questionId and null fallback in zh-CN", async () => {
  const baseItem = {
    agentId: "m1:t1" as const,
    agentName: "Claude",
    provider: "claude_code" as const,
    projectId: PROJECT_ORCA.id,
    projectName: "orca-board",
    status: "waiting" as const,
  };
  const answerPayload = await buildAlertPushPayload({
    kind: "alert_triggered",
    tag: "agent:m1:t1",
    severity: "waiting",
    waitingKind: "answer",
    merged: false,
    agentCount: 1,
    items: [{ ...baseItem, waitingKind: "answer", questionId: "q:00000001" }],
    unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
  });
  expect(answerPayload.body).toBe("Claude · orca-board · 等你回答");
  expect(answerPayload.url).toBe("/?agentId=m1%3At1&focus=q%3A00000001");

  const fallbackPayload = await buildAlertPushPayload({
    kind: "alert_triggered",
    tag: "agent:m1:t1",
    severity: "waiting",
    waitingKind: null,
    merged: false,
    agentCount: 1,
    items: [{ ...baseItem, waitingKind: null, questionId: null }],
    unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
  });
  expect(fallbackPayload.body).toBe("Claude · orca-board · 等你处理");
});

it("keeps AlertSnapshotReason and AlertSnapshotOptions exports wired", () => {
  const reason: AlertSnapshotReason = "resync";
  const opts: AlertSnapshotOptions = { reason };
  expect(opts.reason).toBe("resync");
});
