import {
  workGroupInboxDocName,
  type Segment5BoardEvent,
  type WorkGroupInboxDoc,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  GROUP,
  MIN,
  NOW,
  SceneCore,
  agentOf,
  bootScene,
  iso,
  leadTerminal,
  memberTerminal,
  plantGroup,
  stopScenes,
  terminal,
} from "./board-activity-1124-test-fixture.ts";

afterEach(stopScenes);

const SETTLE = { timeout: 2_000, interval: 20 } as const;

function inboxDoc(entries: WorkGroupInboxDoc["entries"]): WorkGroupInboxDoc {
  return { groupId: GROUP, entries };
}

function leadScene() {
  return new SceneCore([
    terminal("t1", {
      name: "lead-1124",
      labels: { group: GROUP, "orca.role": "lead", "orca.name": "lead-1124" },
    }),
  ]);
}

async function collectEvents(
  board: Awaited<ReturnType<typeof bootScene>>,
  ac: AbortController,
): Promise<{ readonly events: Segment5BoardEvent[]; readonly done: Promise<void> }> {
  const events: Segment5BoardEvent[] = [];
  const done = (async () => {
    for await (const ev of board.subscribeEvents(undefined, ac.signal)) {
      events.push(ev);
    }
  })();
  await vi.waitFor(() => {
    expect(events.some((ev) => ev.kind === "snapshot")).toBe(true);
  }, SETTLE);
  return { events, done };
}

it("excludes completed work groups (merge done) from done_idle while keeping active/worker-done groups flagged", async () => {
  const idleSince = NOW - 30 * MIN;
  const idleMember = {
    ...memberTerminal("t2", "wk-alpha", { state: "idle", app: "claude-code" }),
    status_ms: idleSince,
  };
  const workerDoneInbox = inboxDoc([
    {
      id: "t2#1",
      seq: 1,
      time: iso(idleSince),
      from: "m1:t2",
      role: "worker",
      kind: "done",
      summary: "ticket finished",
      links: [],
      read: false,
    },
  ]);
  const core1 = new SceneCore([leadTerminal(), idleMember]);
  const board1 = await bootScene(core1, {
    beforeStart: (version) => {
      plantGroup(core1, version, ["t2"], []);
      core1.base.writeDocDirect(workGroupInboxDocName(GROUP), workerDoneInbox);
    },
  });
  await vi.waitFor(() => {
    expect(agentOf(board1, "t2")["anomaly"]).toEqual({
      kind: "done_idle",
      since: iso(idleSince),
    });
  }, SETTLE);

  const mergeDoneInbox = inboxDoc([
    {
      id: `merge:${GROUP}#42`,
      seq: 1,
      time: iso(NOW - 5 * MIN),
      from: "orca:merge",
      role: "merge",
      kind: "done",
      summary: "PR #42 merged",
      links: [],
      read: false,
    },
  ]);
  const core2 = new SceneCore([leadTerminal(), idleMember]);
  const board2 = await bootScene(core2, {
    beforeStart: (version) => {
      plantGroup(core2, version, ["t2"], []);
      core2.base.writeDocDirect(workGroupInboxDocName(GROUP), mergeDoneInbox);
    },
  });
  await vi.waitFor(() => {
    expect(agentOf(board2, "t2")["anomaly"] ?? null).toBeNull();
  }, SETTLE);
  await core2.reconnect();
  await vi.waitFor(() => {
    expect(agentOf(board2, "t2")["anomaly"] ?? null).toBeNull();
  }, SETTLE);
});

it("emits lastActivityAt, waitingOn, and anomaly on agent_upserted", async () => {
  const core = leadScene();
  const board = await bootScene(core, {
    beforeStart: (version) => { plantGroup(core, version, [], []); },
  });
  const ac = new AbortController();
  const { events, done } = await collectEvents(board, ac);

  await core.setStatus(
    "t1",
    { state: "blocked", app: "claude-code", kind: "permission", msg: "Allow?" },
    NOW - 5 * MIN,
  );
  await vi.waitFor(() => {
    const upsert = events.find(
      (ev) => ev.kind === "agent_upserted" && ev.agent.terminalId === "m1:t1",
    );
    expect(upsert).toMatchObject({
      kind: "agent_upserted",
      agent: {
        lastActivityAt: iso(NOW),
        waitingOn: { kind: "owner", since: iso(NOW - 5 * MIN) },
        anomaly: { kind: "approval_stuck", since: iso(NOW - 5 * MIN) },
      },
    });
  }, SETTLE);
  ac.abort();
  await done;
});

it("emits ephemeral agent_activity on merge task changes without advancing durable seq", async () => {
  const core = leadScene();
  const board = await bootScene(core, {
    beforeStart: (version) => { plantGroup(core, version, [], []); },
  });
  const ac = new AbortController();
  const { events, done } = await collectEvents(board, ac);
  const seqBeforeMerge = board.listAgents({ kind: "owner" }).latestSeq;

  board.updateActiveMergeTasks?.([
    {
      taskId: `merge:${GROUP}#99`,
      groupId: GROUP,
      prNumber: 99,
      position: 2,
      enqueuedAt: iso(NOW - 180 * MIN),
    },
  ]);
  await vi.waitFor(() => {
    const live = events.find(
      (ev) => ev.kind === "agent_activity" && ev.agentId === "m1:t1" && ev.waitingOn?.kind === "merge_queue",
    );
    expect(live).toMatchObject({
      kind: "agent_activity",
      agentId: "m1:t1",
      waitingOn: { kind: "merge_queue", prNumber: 99, position: 2, since: iso(NOW - 180 * MIN) },
      anomaly: null,
    });
    expect(typeof (live?.kind === "agent_activity" ? live.lastActivityAt : undefined)).toBe("string");
  }, SETTLE);
  expect(board.listAgents({ kind: "owner" }).latestSeq).toBe(seqBeforeMerge);

  board.updateActiveMergeTasks?.([]);
  await vi.waitFor(() => {
    expect(events.some((ev) =>
      ev.kind === "agent_activity" && ev.agentId === "m1:t1" && ev.waitingOn === null && ev.anomaly?.kind === "stalled",
    )).toBe(true);
  }, SETTLE);
  expect(board.listAgents({ kind: "owner" }).latestSeq).toBe(seqBeforeMerge);
  ac.abort();
  await done;
});
