import { describe, expect, it } from "vitest";
import {
  AgentSummarySchema,
  ListAgentsOutputSchema,
  PlainTerminalSummarySchema,
  ProjectGroupSchema,
  ReadTerminalScreenInputSchema,
  ReadTerminalScreenOutputSchema,
  ResizeTerminalScreenInputSchema,
  ResizeTerminalScreenOutputSchema,
  Segment3BoardEventSchema,
  SnapshotEventSchema,
  TERMINAL_SCREEN_MAX_LINES,
  TerminalScreenStreamEventSchema,
  WatchTerminalScreenInputSchema,
  deriveLocalProjectId,
  deriveRemoteProjectId,
  groupAndSortProjectItems,
  shouldApplySegment3BoardEvent,
  type AgentSummary,
  type PlainTerminalSummary,
  type ProjectSummary,
  type Segment3BoardEvent,
} from "../index.ts";

const TS = "2026-12-07T08:00:00Z";
const REMOTE_PROJECT_ID =
  deriveRemoteProjectId("https://github.com/ng-technology-llc/orca-board.git") ??
  "";
const OTHER_REMOTE_PROJECT_ID =
  deriveRemoteProjectId("https://gitlab.com/team/other.git") ?? "";
const LOCAL_M1_PROJECT_ID = deriveLocalProjectId("m1", "/tmp/plain");
const LOCAL_M2_PROJECT_ID = deriveLocalProjectId("m2", "/tmp/plain");

function makeAgent(overrides: Record<string, unknown> = {}): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: REMOTE_PROJECT_ID,
    name: "worker-1",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: TS,
    activity: "running checks",
    turnSeq: 1,
    conversationSeq: 3,
    ...overrides,
  });
}

function makePlainTerminal(
  overrides: Record<string, unknown> = {},
): PlainTerminalSummary {
  return PlainTerminalSummarySchema.parse({
    id: "m1:t9",
    machineCode: "m1",
    machineLabel: null,
    projectId: REMOTE_PROJECT_ID,
    name: "dev-shell",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    title: "zsh",
    command: "zsh",
    startedAt: TS,
    ...overrides,
  });
}

describe("PlainTerminalSummarySchema positive cases", () => {
  it("accepts plain terminals, mixed groups, terminal-only projects, and conversationSeq", () => {
    const plainM1 = makePlainTerminal();
    const plainM2 = makePlainTerminal({
      id: "m2:t4", machineCode: "m2", machineLabel: "studio",
      name: "remote-log", title: null, command: null, machineReachable: false,
    });
    const remoteAgent = makeAgent({
      id: "m2:t2", terminalId: "m2:t2", machineCode: "m2",
      machineLabel: "studio", machineReachable: false,
    });
    const localOnly = makePlainTerminal({
      id: "m1:t10", projectId: LOCAL_M1_PROJECT_ID, name: "scratch-shell",
    });

    expect(
      ListAgentsOutputSchema.safeParse({
        serverTime: TS,
        latestSeq: 5,
        projects: [
          {
            kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null,
            name: "orca-board", agents: [makeAgent(), remoteAgent], terminals: [plainM1, plainM2],
          },
          {
            kind: "local", id: LOCAL_M1_PROJECT_ID, machineCode: "m1",
            name: "plain", agents: [], terminals: [localOnly],
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      SnapshotEventSchema.safeParse({
        kind: "snapshot", seq: 5, serverTime: TS, reason: "initial",
        projects: [
          { kind: "local", id: LOCAL_M1_PROJECT_ID, machineCode: "m1", name: "plain", agents: [], terminals: [localOnly] },
        ],
      }).success,
    ).toBe(true);
  });
});

describe("PlainTerminalSummarySchema negative cases", () => {
  it("rejects malformed plain terminals, colliding ids, empty groups, and inconsistent reachability", () => {
    const badTerminals: readonly unknown[] = [
      { ...makePlainTerminal(), id: "m2:t9" },
      { ...makePlainTerminal(), projectId: LOCAL_M2_PROJECT_ID },
      { ...makePlainTerminal(), machineReachable: false },
      { ...makePlainTerminal(), name: "" },
      { ...makePlainTerminal(), title: "" },
      { ...makePlainTerminal(), command: "" },
      { ...makePlainTerminal(), extraField: true },
    ];
    for (const bad of badTerminals) {
      expect(PlainTerminalSummarySchema.safeParse(bad).success).toBe(false);
    }

    const badGroups: readonly unknown[] = [
      { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "empty", agents: [], terminals: [] },
      { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "dup-term", agents: [], terminals: [makePlainTerminal(), makePlainTerminal()] },
      { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "clash", agents: [makeAgent({ terminalId: "m1:t9" })], terminals: [makePlainTerminal()] },
      { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "wrong-proj", agents: [], terminals: [makePlainTerminal({ projectId: OTHER_REMOTE_PROJECT_ID })] },
    ];
    for (const bad of badGroups) {
      expect(ProjectGroupSchema.safeParse(bad).success).toBe(false);
    }

    expect(
      ListAgentsOutputSchema.safeParse({
        serverTime: TS, latestSeq: 2,
        projects: [{
          kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "orca-board",
          agents: [makeAgent({ id: "m2:t2", terminalId: "m2:t2", machineCode: "m2", machineReachable: true })],
          terminals: [makePlainTerminal({ id: "m2:t9", machineCode: "m2", machineReachable: false })],
        }],
      }).success,
    ).toBe(false);
  });
});

it("validates parentTerminalId cross-machine ids and roleLabel/groupLabel length boundaries on both summaries", () => {
  expect(
    PlainTerminalSummarySchema.safeParse({
      ...makePlainTerminal(),
      parentTerminalId: "m2:t4",
      roleLabel: "r".repeat(119),
      groupLabel: "g".repeat(120),
    }).success,
  ).toBe(true);
  expect(
    AgentSummarySchema.safeParse({
      ...makeAgent(),
      parentTerminalId: "m2:t4",
      roleLabel: "r".repeat(119),
      groupLabel: "g".repeat(120),
    }).success,
  ).toBe(true);
  for (const bad of [
    { ...makePlainTerminal(), parentTerminalId: "t9" },
    { ...makePlainTerminal(), parentTerminalId: "box/t9" },
    { ...makePlainTerminal(), roleLabel: "" },
    { ...makePlainTerminal(), roleLabel: "r".repeat(121) },
    { ...makePlainTerminal(), groupLabel: "" },
    { ...makePlainTerminal(), groupLabel: "g".repeat(121) },
  ]) {
    expect(PlainTerminalSummarySchema.safeParse(bad).success).toBe(false);
  }
  for (const bad of [
    { ...makeAgent(), parentTerminalId: "box/t4" },
    { ...makeAgent(), roleLabel: "" },
    { ...makeAgent(), roleLabel: "r".repeat(121) },
    { ...makeAgent(), groupLabel: "" },
    { ...makeAgent(), groupLabel: "g".repeat(121) },
  ]) {
    expect(AgentSummarySchema.safeParse(bad).success).toBe(false);
  }
});

describe("groupAndSortProjectItems and ReadTerminalScreen schemas", () => {
  it("groups and sorts waiting projects first, plain-terminal-only projects stably, and validates readScreen", () => {
    const projects = new Map<string, ProjectSummary>([
      [REMOTE_PROJECT_ID, { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "zeta" }],
      [LOCAL_M1_PROJECT_ID, { kind: "local", id: LOCAL_M1_PROJECT_ID, machineCode: "m1", name: "alpha" }],
    ]);
    const waitingAgent = makeAgent({ status: "waiting", waitingKind: "approval" });
    const termB = makePlainTerminal({ id: "m1:t20", projectId: LOCAL_M1_PROJECT_ID, name: "server" });
    const termA = makePlainTerminal({ id: "m1:t10", projectId: LOCAL_M1_PROJECT_ID, name: "build" });

    const groups = groupAndSortProjectItems(projects, [waitingAgent], [termB, termA]);
    expect(groups.map((g) => g.name)).toEqual(["zeta", "alpha"]);
    expect(groups[1]?.agents).toEqual([]);
    expect(groups[1]?.terminals?.map((t) => t.name)).toEqual(["build", "server"]);

    expect(ReadTerminalScreenInputSchema.safeParse({ terminalId: "m1:t9" }).success).toBe(true);
    expect(ReadTerminalScreenInputSchema.safeParse({ terminalId: "m1:t9", lines: TERMINAL_SCREEN_MAX_LINES }).success).toBe(true);
    expect(ReadTerminalScreenInputSchema.safeParse({ terminalId: "m1:t9", lines: TERMINAL_SCREEN_MAX_LINES + 1 }).success).toBe(false);
    expect(ReadTerminalScreenInputSchema.safeParse({ terminalId: "m1:t9", lines: -1 }).success).toBe(false);
    expect(ReadTerminalScreenOutputSchema.safeParse({ terminalId: "m1:t9", serverTime: TS, cols: 120, rows: 40, content: "$ ls\n", incomplete: false, incompleteReason: null }).success).toBe(true);
    expect(ReadTerminalScreenOutputSchema.safeParse({ terminalId: "m1:t9", serverTime: TS, cols: 120, rows: 40, content: "running", incomplete: true, incompleteReason: "working" }).success).toBe(true);
    expect(ReadTerminalScreenOutputSchema.safeParse({ terminalId: "m1:t9", serverTime: TS, cols: 120, rows: 40, content: "x", incomplete: true, incompleteReason: null }).success).toBe(false);
    expect(ReadTerminalScreenOutputSchema.safeParse({ terminalId: "m1:t9", serverTime: TS, cols: 120, rows: 40, content: "x", incomplete: false, incompleteReason: "truncated" }).success).toBe(false);

    expect(WatchTerminalScreenInputSchema.safeParse({ terminalId: "m1:t9" }).success).toBe(true);
    expect(WatchTerminalScreenInputSchema.safeParse({ terminalId: "m1:t9", cols: 80, rows: 24 }).success).toBe(true);
    expect(WatchTerminalScreenInputSchema.safeParse({ terminalId: "m1:t9", cols: 80 }).success).toBe(false);
    expect(WatchTerminalScreenInputSchema.safeParse({ terminalId: "bad" }).success).toBe(false);
    expect(ResizeTerminalScreenInputSchema.safeParse({ terminalId: "m1:t9", streamId: "s1", cols: 80, rows: 24 }).success).toBe(true);
    expect(ResizeTerminalScreenOutputSchema.safeParse({ cols: 80, rows: 24 }).success).toBe(true);
    expect(TerminalScreenStreamEventSchema.safeParse({ kind: "init", cols: 113, rows: 37 }).success).toBe(true);
    expect(TerminalScreenStreamEventSchema.safeParse({ kind: "init", cols: 113, rows: 37, streamId: "s1" }).success).toBe(true);
    expect(TerminalScreenStreamEventSchema.safeParse({ kind: "output", data: "aGVsbG8=" }).success).toBe(true);
    expect(TerminalScreenStreamEventSchema.safeParse({ kind: "resize", cols: 140, rows: 45 }).success).toBe(true);
    expect(TerminalScreenStreamEventSchema.safeParse({ kind: "end", reason: "exited" }).success).toBe(true);
    expect(TerminalScreenStreamEventSchema.safeParse({ kind: "init", cols: 0, rows: 37 }).success).toBe(false);
    expect(TerminalScreenStreamEventSchema.safeParse({ kind: "end", reason: "" }).success).toBe(false);
  });
});

describe("Segment 3 board events and continuity rules", () => {
  it("validates terminal_upserted, terminal_removed, conversation_updated, and continuity decisions", () => {
    const termUpsert: Segment3BoardEvent = {
      kind: "terminal_upserted", seq: 6, serverTime: TS,
      project: { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "orca-board" },
      terminal: makePlainTerminal(),
    };
    const termRemove: Segment3BoardEvent = {
      kind: "terminal_removed", seq: 7, serverTime: TS, terminalId: "m1:t9", projectId: REMOTE_PROJECT_ID,
    };
    const convHint: Segment3BoardEvent = {
      kind: "conversation_updated", seq: 7, serverTime: TS, agentId: "m1:t1", conversationSeq: 4,
    };

    expect(Segment3BoardEventSchema.safeParse(termUpsert).success).toBe(true);
    expect(Segment3BoardEventSchema.safeParse(termRemove).success).toBe(true);
    expect(Segment3BoardEventSchema.safeParse(convHint).success).toBe(true);
    expect(Segment3BoardEventSchema.safeParse({ ...termUpsert, project: { kind: "remote_repo", id: OTHER_REMOTE_PROJECT_ID, machineCode: null, name: "other" } }).success).toBe(false);
    expect(Segment3BoardEventSchema.safeParse({ kind: "terminal_removed", seq: 7, serverTime: TS, terminalId: "m2:t9", projectId: LOCAL_M1_PROJECT_ID }).success).toBe(false);
    expect(Segment3BoardEventSchema.safeParse({ kind: "conversation_updated", seq: 7, serverTime: TS, agentId: "m1:t1", conversationSeq: 0 }).success).toBe(false);

    expect(shouldApplySegment3BoardEvent(termUpsert, 5)).toEqual({ apply: true, nextDurableSeq: 6, resync: false });
    expect(shouldApplySegment3BoardEvent(termUpsert, 6)).toEqual({ apply: false, nextDurableSeq: 6, resync: false });
    expect(shouldApplySegment3BoardEvent(termRemove, 5)).toEqual({ apply: false, nextDurableSeq: 5, resync: true });
    expect(shouldApplySegment3BoardEvent(convHint, 7)).toEqual({ apply: true, nextDurableSeq: 7, resync: false });
    expect(shouldApplySegment3BoardEvent(convHint, 8)).toEqual({ apply: false, nextDurableSeq: 8, resync: false });
    expect(shouldApplySegment3BoardEvent(convHint, 6)).toEqual({ apply: false, nextDurableSeq: 6, resync: true });
    expect(shouldApplySegment3BoardEvent(convHint, null)).toEqual({ apply: false, nextDurableSeq: null, resync: true });
  });
});
