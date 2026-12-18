// @vitest-environment happy-dom
import {
  AgentSummarySchema, BoardEventSchema, ProjectGroupSchema, Segment3BoardEventSchema,
  type AgentSummary, type BoardEvent, type ProjectGroup,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { OFFLINE_STATE_THRESHOLD_MS, createBoardStore, resolveDisconnectedState } from "./board-store.ts";

function makeAgent(overrides: Record<string, unknown>): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
    projectId: "repo:1111111111111111", name: "agent-1", parentTerminalId: null,
    roleLabel: null, groupLabel: null, provider: "claude_code", status: "working",
    waitingKind: null, statusSince: "2026-12-06T10:00:00.000Z", activity: "Running tests", turnSeq: 1,
    ...overrides,
  });
}

function makeProjectGroup(id: `repo:${string}`, name: string, agents: AgentSummary[]): ProjectGroup {
  return ProjectGroupSchema.parse({ kind: "remote_repo", id, machineCode: null, name, agents });
}

function createMixedSnapshot(): BoardEvent {
  const alphaProject = makeProjectGroup("repo:1111111111111111", "alpha", [
    makeAgent({
      id: "m1:t1",
      terminalId: "m1:t1",
      projectId: "repo:1111111111111111",
      name: "alpha-reply",
      status: "new_reply",
      statusSince: "2026-12-06T10:05:00.000Z",
    }),
  ]);
  const zetaProject = makeProjectGroup("repo:2222222222222222", "zeta", [
    makeAgent({
      id: "m1:t2",
      terminalId: "m1:t2",
      projectId: "repo:2222222222222222",
      name: "zeta-working",
      status: "working",
      statusSince: "2026-12-06T10:02:00.000Z",
    }),
    makeAgent({
      id: "m1:t3",
      terminalId: "m1:t3",
      projectId: "repo:2222222222222222",
      name: "zeta-waiting",
      status: "waiting",
      waitingKind: "approval",
      statusSince: "2026-12-06T10:01:00.000Z",
    }),
  ]);
  return BoardEventSchema.parse({
    kind: "snapshot",
    seq: 5,
    serverTime: "2026-12-06T10:10:00.000Z",
    reason: "initial",
    projects: [alphaProject, zetaProject],
  });
}

it("orders waiting projects and agents first, and deduplicates events by seq", () => {
  const store = createBoardStore();
  expect(
    store.applyEvent(createMixedSnapshot(), Date.parse("2026-12-06T10:09:58.000Z")),
  ).toBe("applied");

  const state = store.getSnapshot();
  expect(state.hasSnapshot).toBe(true);
  expect(state.lastAppliedDurableSeq).toBe(5);
  expect(state.serverTimeOffsetMs).toBe(2000);
  expect(state.totalAgentCount).toBe(3);
  expect(state.waitingAgentCount).toBe(1);
  expect(state.projects.map((p) => p.name)).toEqual(["zeta", "alpha"]);
  expect(state.projects[0]?.agents.map((a) => a.id)).toEqual(["m1:t3", "m1:t2"]);

  const staleUpsert = BoardEventSchema.parse({
    kind: "agent_upserted",
    seq: 5,
    serverTime: "2026-12-06T10:10:01.000Z",
    project: {
      kind: "remote_repo",
      id: "repo:1111111111111111",
      machineCode: null,
      name: "alpha",
    },
    agent: makeAgent({ id: "m1:t1", terminalId: "m1:t1", status: "idle" }),
  });
  expect(store.applyEvent(staleUpsert)).toBe("ignored");

  const activityEvent = BoardEventSchema.parse({
    kind: "agent_activity",
    seq: 5,
    serverTime: "2026-12-06T10:10:02.000Z",
    agentId: "m1:t2",
    activity: "Compiling bundle",
  });
  expect(store.applyEvent(activityEvent)).toBe("applied");
  expect(store.getSnapshot().lastAppliedDurableSeq).toBe(5);
  expect(store.getSnapshot().projects[0]?.agents[1]?.activity).toBe(
    "Compiling bundle",
  );
});

it("prunes empty projects on removal and wipes memory on clearAll", () => {
  const store = createBoardStore();
  store.applyEvent(
    BoardEventSchema.parse({
      kind: "snapshot",
      seq: 1,
      serverTime: "2026-12-06T10:00:00.000Z",
      reason: "initial",
      projects: [
        makeProjectGroup("repo:1111111111111111", "solo", [
          makeAgent({ id: "m1:t1", terminalId: "m1:t1" }),
        ]),
      ],
    }),
  );
  expect(store.getSnapshot().projects).toHaveLength(1);

  store.applyEvent(
    BoardEventSchema.parse({
      kind: "agent_removed",
      seq: 2,
      serverTime: "2026-12-06T10:00:05.000Z",
      agentId: "m1:t1",
      projectId: "repo:1111111111111111",
    }),
  );
  expect(store.getSnapshot().projects).toHaveLength(0);
  expect(store.getSnapshot().lastAppliedDurableSeq).toBe(2);

  store.clearAll();
  expect(store.getSnapshot().hasSnapshot).toBe(false);
  expect(store.getSnapshot().lastAppliedDurableSeq).toBeNull();
});

it("keeps non-waiting project and agent order stable across status changes and preserves untouched references on agent_activity (review #6)", () => {
  const store = createBoardStore();
  store.applyEvent(
    BoardEventSchema.parse({
      kind: "snapshot",
      seq: 1,
      serverTime: "2026-12-06T10:00:00.000Z",
      reason: "initial",
      projects: [
        makeProjectGroup("repo:1111111111111111", "alpha", [
          makeAgent({
            id: "m1:t1",
            terminalId: "m1:t1",
            projectId: "repo:1111111111111111",
            name: "agent-a",
            status: "idle",
            statusSince: "2026-12-06T10:00:00.000Z",
          }),
          makeAgent({
            id: "m1:t2",
            terminalId: "m1:t2",
            projectId: "repo:1111111111111111",
            name: "agent-b",
            status: "new_reply",
            statusSince: "2026-12-06T10:01:00.000Z",
          }),
        ]),
        makeProjectGroup("repo:2222222222222222", "beta", [
          makeAgent({
            id: "m1:t3",
            terminalId: "m1:t3",
            projectId: "repo:2222222222222222",
            name: "agent-c",
            status: "working",
            statusSince: "2026-12-06T10:02:00.000Z",
          }),
        ]),
      ],
    }),
  );

  // Neither project has waiting agents -> stable alphabetical project order & stable non-waiting row order
  const snap1 = store.getSnapshot();
  expect(snap1.projects.map((p) => p.name)).toEqual(["alpha", "beta"]);
  expect(snap1.projects[0]?.agents.map((a) => a.name)).toEqual([
    "agent-a",
    "agent-b",
  ]);

  // Updating agent_activity in beta must keep alpha ProjectGroup object reference intact
  const alphaRefBefore = snap1.projects[0];
  store.applyEvent(
    BoardEventSchema.parse({
      kind: "agent_activity",
      seq: 1,
      serverTime: "2026-12-06T10:02:05.000Z",
      agentId: "m1:t3",
      activity: "Step 2",
    }),
  );
  const snap2 = store.getSnapshot();
  expect(snap2.projects[0]).toBe(alphaRefBefore);
  expect(snap2.projects[1]?.agents[0]?.activity).toBe("Step 2");
});

function makePlainTerminalSnapshot() {
  return Segment3BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-07T10:00:00.000Z",
    reason: "initial",
    projects: [
      ProjectGroupSchema.parse({
        kind: "remote_repo",
        id: "repo:1111111111111111",
        machineCode: null,
        name: "alpha",
        agents: [makeAgent({ id: "m1:t1", terminalId: "m1:t1" })],
        terminals: [
          {
            id: "m1:t9",
            machineCode: "m1",
            machineLabel: null,
            projectId: "repo:1111111111111111",
            name: "shell-1",
            parentTerminalId: null,
            roleLabel: null,
            groupLabel: null,
            title: "zsh ~/alpha",
            command: "zsh",
            startedAt: "2026-12-07T09:50:00.000Z",
          },
        ],
      }),
    ],
  });
}

it("handles plain terminal upserts/removals and ephemeral conversation_updated hints", () => {
  const store = createBoardStore();
  store.applyEvent(makePlainTerminalSnapshot());
  expect(store.getSnapshot().totalTerminalCount).toBe(1);
  expect(store.getSnapshot().projects[0]?.terminals?.[0]?.id).toBe("m1:t9");

  expect(
    store.applyEvent(
      Segment3BoardEventSchema.parse({
        kind: "conversation_updated", seq: 1, serverTime: "2026-12-07T10:00:02.000Z",
        agentId: "m1:t1", conversationSeq: 7,
      }),
    ),
  ).toBe("applied");
  expect(store.getSnapshot().projects[0]?.agents[0]?.conversationSeq).toBe(7);

  expect(
    store.applyEvent(
      Segment3BoardEventSchema.parse({
        kind: "terminal_upserted", seq: 2, serverTime: "2026-12-07T10:00:03.000Z",
        project: { kind: "local", id: "local:m1:2222222222222222", machineCode: "m1", name: "scratch" },
        terminal: {
          id: "m1:t10", machineCode: "m1", machineLabel: null,
          projectId: "local:m1:2222222222222222", name: "htop-term",
          parentTerminalId: null, roleLabel: null, groupLabel: null,
          title: null, command: "htop", startedAt: "2026-12-07T10:00:03.000Z",
        },
      }),
    ),
  ).toBe("applied");
  expect(store.getSnapshot().totalTerminalCount).toBe(2);

  expect(
    store.applyEvent(
      Segment3BoardEventSchema.parse({
        kind: "terminal_removed", seq: 3, serverTime: "2026-12-07T10:00:04.000Z",
        terminalId: "m1:t10", projectId: "local:m1:2222222222222222",
      }),
    ),
  ).toBe("applied");
  expect(store.getSnapshot().totalTerminalCount).toBe(1);
});

it("tracks disconnectedSinceMs across reconnecting/offline transitions and clears on connected or clearAll", () => {
  const store = createBoardStore();
  store.setConnectionState("connecting", 1_000);
  expect(store.getSnapshot().disconnectedSinceMs).toBeNull();

  store.setConnectionState("connected", 1_050);
  expect(store.getSnapshot().disconnectedSinceMs).toBeNull();

  store.setConnectionState("reconnecting", 5_000);
  expect(store.getSnapshot().connectionState).toBe("reconnecting");
  expect(store.getSnapshot().disconnectedSinceMs).toBe(5_000);
  expect(resolveDisconnectedState(5_000, 5_500, true)).toBe("reconnecting");
  expect(resolveDisconnectedState(5_000, 5_500, false)).toBe("offline");
  expect(resolveDisconnectedState(5_000, 5_000 + OFFLINE_STATE_THRESHOLD_MS, true)).toBe("offline");

  store.setConnectionState("offline", 5_000 + OFFLINE_STATE_THRESHOLD_MS);
  expect(store.getSnapshot().connectionState).toBe("offline");
  expect(store.getSnapshot().disconnectedSinceMs).toBe(5_000);

  store.setConnectionState("connected", 90_000);
  expect(store.getSnapshot().connectionState).toBe("connected");
  expect(store.getSnapshot().disconnectedSinceMs).toBeNull();
});

it("deducts background durations accurately across repeated hide and show cycles", () => {
  const store = createBoardStore();
  store.setConnectionState("connected", 1_000);
  store.setConnectionState("reconnecting", 10_000);
  store.syncVisibility(true, 30_000);
  store.syncVisibility(false, 120_000);
  expect(store.getSnapshot().disconnectedSinceMs).toBe(100_000);
  expect(store.getSnapshot().connectionState).toBe("reconnecting");

  store.syncVisibility(true, 125_000);
  store.syncVisibility(true, 185_000);
  store.syncVisibility(false, 245_000);
  expect(store.getSnapshot().disconnectedSinceMs).toBe(220_000);
  expect(store.getSnapshot().connectionState).toBe("reconnecting");
  expect(resolveDisconnectedState(store.getSnapshot().disconnectedSinceMs, 279_000, true)).toBe("reconnecting");
  expect(resolveDisconnectedState(store.getSnapshot().disconnectedSinceMs, 280_000, true)).toBe("offline");
  store.setConnectionState("offline", 280_000);
  store.syncVisibility(true, 280_000);
  store.syncVisibility(false, 350_000);
  expect(store.getSnapshot().disconnectedSinceMs).toBe(290_000);
});
