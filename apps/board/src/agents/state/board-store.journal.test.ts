// 流水账变了的通知（journal_changed）：只是告诉要看流水账的页面自己重新查，看板上的数据和序号都不动。
import { AgentSummarySchema, BoardEventSchema, ProjectGroupSchema, Segment5BoardEventSchema } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { createBoardStore } from "./board-store.ts";

const PROJECT = "repo:2222222222222222";
const SNAPSHOT_AT = "2026-12-23T10:10:00.000Z";

function storeWithAgent() {
  const store = createBoardStore();
  const agent = AgentSummarySchema.parse({
    id: "m1:t3", terminalId: "m1:t3", machineCode: "m1", machineLabel: null, projectId: PROJECT, name: "worker-101",
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "working", waitingKind: null,
    statusSince: "2026-12-23T10:01:00.000Z", activity: null, turnSeq: 1,
  });
  const project = ProjectGroupSchema.parse({ kind: "remote_repo", id: PROJECT, machineCode: null, name: "zeta", agents: [agent] });
  store.applyEvent(BoardEventSchema.parse({ kind: "snapshot", seq: 5, serverTime: SNAPSHOT_AT, reason: "initial", projects: [project] }), Date.parse(SNAPSHOT_AT));
  return store;
}

it.each([{ issue: 101 }, { issue: null }])("单号 $issue 变了：项目、AI、终端、序号都不变，不通知页面，也不要求重新同步", ({ issue }) => {
  const store = storeWithAgent();
  const before = store.getSnapshot();
  const listener = vi.fn();
  store.subscribe(listener);

  const event = Segment5BoardEventSchema.parse({ kind: "journal_changed", seq: 5, serverTime: "2026-12-23T10:10:09.000Z", projectId: PROJECT, issue });
  expect(store.applyEvent(event, Date.parse("2026-12-23T10:10:01.000Z"))).toBe("ignored");

  expect(store.getSnapshot()).toBe(before);
  expect(before).toMatchObject({ lastAppliedDurableSeq: 5, totalAgentCount: 1 });
  expect(listener).not.toHaveBeenCalled();
});
