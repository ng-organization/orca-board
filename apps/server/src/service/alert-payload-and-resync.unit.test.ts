import {
  ProjectGroupSchema,
  type AgentSummary,
  type ProjectGroup,
  type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  buildAlertPushPayload,
  type AlertTriggeredDraft,
} from "./alert-payload-builder.ts";
import {
  createAlertRuleEngine,
  type AlertPresenceReader,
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

const NEVER_SUPPRESSED: AlertPresenceReader = {
  getSuppressionState: () => ({ pushSuppressed: false, suppressUntilMs: null }),
};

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

function twoItemEvent(): AlertTriggeredDraft {
  return {
    kind: "alert_triggered",
    tag: "merged",
    severity: "waiting",
    waitingKind: "approval",
    merged: true,
    agentCount: 2,
    items: [
      {
        agentId: "m1:t1",
        agentName: "Claude",
        provider: "claude_code",
        projectId: PROJECT_ORCA.id,
        projectName: "orca-board",
        status: "waiting",
        waitingKind: "approval",
        questionId: null,
      },
      {
        agentId: "m1:t2",
        agentName: "agy",
        provider: "agy",
        projectId: PROJECT_TODO.id,
        projectName: "todo-hub",
        status: "waiting",
        waitingKind: "approval",
        questionId: null,
      },
    ],
    unreadCounts: { total: 2, waiting: 2, error: 0, newReply: 0 },
  };
}

it("cancels merge-buffered alert when agent leaves to working/idle and resets after 5s working", async () => {
  const sse: AlertTriggeredDraft[] = [];
  const pushes: AlertTriggeredDraft[] = [];
  const engine = createAlertRuleEngine({
    presenceTracker: NEVER_SUPPRESSED,
    emitSseAlert: (event) => sse.push(event),
    sendWebPush: (event) => pushes.push(event),
  });
  engine.onSnapshot(buildSnapshot([agentEntry("m1:t1", "idle"), agentEntry("m1:t2", "idle")]));
  engine.onAgentUpserted(agentEntry("m1:t1", "waiting:approval"));
  engine.onAgentUpserted(agentEntry("m1:t2", "waiting:approval"));
  await advanceTo(4_000);
  engine.onAgentUpserted(agentEntry("m1:t1", "working"));
  engine.onAgentUpserted(agentEntry("m1:t2", "idle"));
  await advanceTo(6_000);
  expect(sse).toHaveLength(0);
  expect(pushes).toHaveLength(0);

  await advanceTo(9_000);
  engine.onAgentUpserted(agentEntry("m1:t1", "waiting:approval"));
  await advanceTo(15_000);
  expect(sse).toHaveLength(1);
  expect(sse[0]).toMatchObject({ severity: "waiting", tag: "agent:m1:t1", merged: false });
  expect(pushes).toHaveLength(1);
  engine.close();
});

it("keeps pushed locks and triggers new entries on resync snapshot without losing removals", async () => {
  const sse: AlertTriggeredDraft[] = [];
  const engine = createAlertRuleEngine({
    presenceTracker: NEVER_SUPPRESSED,
    emitSseAlert: (event) => sse.push(event),
    sendWebPush: () => {},
  });
  engine.onSnapshot(
    buildSnapshot([
      agentEntry("m1:t1", "idle"),
      agentEntry("m1:t2", "idle"),
      agentEntry("m1:t3", "idle"),
    ]),
    { reason: "initial" },
  );
  engine.onAgentUpserted(agentEntry("m1:t1", "waiting:approval"));
  engine.onAgentUpserted(agentEntry("m1:t3", "error"));
  await advanceTo(6_000);
  expect(sse).toHaveLength(1);
  expect(sse[0]?.agentCount).toBe(2);

  engine.onAgentUpserted(agentEntry("m1:t2", "waiting:login"));
  await advanceTo(9_500);
  engine.onSnapshot(
    buildSnapshot([
      agentEntry("m1:t1", "waiting:approval"),
      agentEntry("m1:t2", "idle"),
      agentEntry("m1:t4", "error", { project: PROJECT_TODO }),
    ]),
    { reason: "resync" },
  );
  await advanceTo(20_000);
  expect(sse).toHaveLength(2);
  expect(sse[1]).toMatchObject({ severity: "error", tag: "agent:m1:t4", merged: false });

  engine.onSnapshot(
    buildSnapshot([
      agentEntry("m1:t1", "waiting:approval"),
      agentEntry("m1:t4", "error", { project: PROJECT_TODO }),
    ]),
  );
  await advanceTo(30_000);
  expect(sse).toHaveLength(2);
  engine.close();
});

it("does not emit unhandledRejection when async or sync private-text filters fail", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const event = twoItemEvent();
    await expect(
      buildAlertPushPayload(event, {
        filterPrivateText: (text, field) =>
          field === "agentName" && text === "Claude"
            ? Promise.reject(new Error("async boom 1"))
            : Promise.reject(new Error("async boom 2")),
      }),
    ).rejects.toThrow("async boom 1");

    await expect(
      Promise.resolve().then(() =>
        buildAlertPushPayload(event, {
          filterPrivateText: (text, field) => {
            if (field === "agentName" && text === "Claude") {
              return Promise.reject(new Error("async before sync throw"));
            }
            if (text === "agy") throw new Error("sync boom");
            return text;
          },
        }),
      ),
    ).rejects.toThrow("sync boom");

    await Promise.resolve();
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
