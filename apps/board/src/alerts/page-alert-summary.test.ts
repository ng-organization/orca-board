import { AgentSummarySchema, ProjectGroupSchema, type AgentSummary, type ProjectGroup } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  EMPTY_DISMISSED_SNAPSHOT,
  buildPageAlertSummary,
  collectOtherAttentionItems,
  createDismissedSnapshot,
  isNarrowOverviewPage,
  reconcileDismissedSnapshot,
  resolveCurrentVisibleAgentId,
} from "./page-alert-summary.ts";

function makeAgent(
  id: string,
  status: AgentSummary["status"],
  waitingKind: AgentSummary["waitingKind"] = status === "waiting" ? "answer" : null,
): AgentSummary {
  return AgentSummarySchema.parse({
    id,
    terminalId: id,
    machineCode: "m1",
    machineLabel: null,
    projectId: "local:m1:aaaaaaaaaaaaaaaa",
    name: `agent-${id}`,
    provider: "claude_code",
    status,
    waitingKind,
    statusSince: "2026-12-21T10:00:00.000Z",
    activity: null,
    turnSeq: 1,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
  });
}

function makeProjects(agents: readonly AgentSummary[]): readonly ProjectGroup[] {
  return [
    ProjectGroupSchema.parse({
      kind: "local",
      id: "local:m1:aaaaaaaaaaaaaaaa",
      machineCode: "m1",
      name: "orca-board",
      agents,
      terminals: [],
    }),
  ];
}

it.each([
  { label: "waiting for approval", status: "waiting", waitingKind: "approval", counted: true },
  { label: "waiting for an answer", status: "waiting", waitingKind: "answer", counted: true },
  { label: "waiting for login", status: "waiting", waitingKind: "login", counted: true },
  { label: "in error", status: "error", waitingKind: null, counted: true },
  { label: "done with a new reply", status: "new_reply", waitingKind: null, counted: false },
  { label: "working", status: "working", waitingKind: null, counted: false },
  { label: "idle", status: "idle", waitingKind: null, counted: false },
] as const)("agent $label: counted = $counted when it is another agent, never counted while its conversation is open", ({ status, waitingKind, counted }) => {
  const agent = makeAgent("m1:t2", status, waitingKind);
  const projects = makeProjects([makeAgent("m1:t1", "working"), agent]);

  expect(collectOtherAttentionItems(projects, makeAgent("m1:t1", "working").id).map((item) => item.agentId)).toEqual(counted ? [agent.id] : []);
  expect(collectOtherAttentionItems(projects, agent.id)).toEqual([]);
});

it("re-surfaces summary when a dismissed error agent escalates to waiting, and clears memory once all dismissed agents recover", () => {
  const initialProjects = makeProjects([makeAgent("m1:t1", "working"), makeAgent("m1:t2", "error")]);
  const initialOther = collectOtherAttentionItems(initialProjects, makeAgent("m1:t1", "working").id);
  const dismissed = createDismissedSnapshot(initialOther);
  expect(buildPageAlertSummary(initialOther, dismissed)).toBeNull();

  // Escalate m1:t2 from error -> waiting: summary must reappear.
  const escalatedProjects = makeProjects([makeAgent("m1:t1", "working"), makeAgent("m1:t2", "waiting", "approval")]);
  const escalatedOther = collectOtherAttentionItems(escalatedProjects, makeAgent("m1:t1", "working").id);
  const afterEscalate = reconcileDismissedSnapshot(dismissed, escalatedProjects, escalatedOther);
  expect(afterEscalate).toBe(EMPTY_DISMISSED_SNAPSHOT);
  expect(buildPageAlertSummary(escalatedOther, afterEscalate)?.kind).toBe("single");

  // Dismiss waiting m1:t2, let it recover to working, then re-enter error: must reappear because memory cleared on recovery.
  const dismissedWaiting = createDismissedSnapshot(escalatedOther);
  const recoveredProjects = makeProjects([makeAgent("m1:t1", "working"), makeAgent("m1:t2", "working")]);
  const recoveredOther = collectOtherAttentionItems(recoveredProjects, makeAgent("m1:t1", "working").id);
  const afterRecovery = reconcileDismissedSnapshot(dismissedWaiting, recoveredProjects, recoveredOther);
  expect(afterRecovery).toBe(EMPTY_DISMISSED_SNAPSHOT);

  const reEnteredProjects = makeProjects([makeAgent("m1:t1", "working"), makeAgent("m1:t2", "error")]);
  const reEnteredOther = collectOtherAttentionItems(reEnteredProjects, makeAgent("m1:t1", "working").id);
  const afterReEnter = reconcileDismissedSnapshot(afterRecovery, reEnteredProjects, reEnteredOther);
  expect(buildPageAlertSummary(reEnteredOther, afterReEnter)?.kind).toBe("single");
});

it("resolves current visible agent only when on conversation page with no active subpage or devices view", () => {
  const agentId = makeAgent("m1:t1", "working").id;
  expect(resolveCurrentVisibleAgentId({ activeMainPage: null, selection: { kind: "agent", agentId } })).toBe(agentId);
  expect(resolveCurrentVisibleAgentId({ activeMainPage: "devices", selection: { kind: "agent", agentId } })).toBeNull();
  expect(resolveCurrentVisibleAgentId({ activeMainPage: null, hasDevicesView: true, selection: { kind: "agent", agentId } })).toBeNull();
  expect(resolveCurrentVisibleAgentId({ activeMainPage: "issues", selection: { kind: "agent", agentId } })).toBeNull();
});

it("identifies narrow full-screen overview list without suppressing desktop empty view or narrow detail/subpages", () => {
  const agentId = makeAgent("m1:t1", "working").id;
  expect(isNarrowOverviewPage({ isWideViewport: false, activeMainPage: null, selection: null })).toBe(true);
  expect(isNarrowOverviewPage({ isWideViewport: true, activeMainPage: null, selection: null })).toBe(false);
  expect(isNarrowOverviewPage({ isWideViewport: false, activeMainPage: null, selection: { kind: "agent", agentId } })).toBe(false);
  expect(isNarrowOverviewPage({ isWideViewport: false, activeMainPage: "devices", selection: null })).toBe(false);
  expect(isNarrowOverviewPage({ isWideViewport: false, activeMainPage: "issues", selection: null })).toBe(false);
  expect(isNarrowOverviewPage({ isWideViewport: false, activeMainPage: null, hasDevicesView: true, selection: null })).toBe(false);
});
