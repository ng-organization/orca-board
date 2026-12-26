import {
  AgentIdSchema,
  OTHER_PROJECT_ID,
  ProjectIdSchema,
  type AgentSummary,
  type ProjectSummary,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PHONE, startAlerts } from "./alerts-service-test-fixture.ts";
import { createWatchdogPatrolState, runWholeMachinePatrol, type WatchdogPushNotice } from "./watchdog-patrol.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 26, 10);

function makeTerminal(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address,
    parent: null,
    labels: { "orca.name": address },
    argv: ["claude"],
    cwd: "/work/repo",
    state: "live",
    title: "",
    turn: 0,
    reported: true,
    created_ms: NOW - 60 * MIN,
    status_ms: NOW,
    pid: 100,
    status: { state: "blocked", app: "claude-code", kind: "permission", msg: "allow tool" },
    ...patch,
  };
}

function makePatrolDeps(options: {
  readonly nowMs: number;
  readonly state: ReturnType<typeof createWatchdogPatrolState>;
  readonly pushes: WatchdogPushNotice[];
  readonly failPush?: boolean;
}) {
  return {
    herdrClient: {
      readTerminalScreen: () => Promise.resolve({ text: "permission prompt", complete: true, how: "tail" as const, why: null }),
    },
    herdrDispatch: {
      sendToTerminal: () => Promise.resolve({ turn: 0 }),
    },
    cpuProbe: {
      sample: (roots: readonly unknown[]) => Promise.resolve(roots.map(() => ({ active: false, summary: "idle", processes: [] }))),
    },
    limits: {
      stallMinutes: 20,
      backgroundWaitMinutes: 60,
      liaisonWaitMinutes: 20,
      parentWaitMinutes: 5,
    },
    state: options.state,
    pushOwner: (notice: WatchdogPushNotice) => {
      if (options.failPush === true) return Promise.resolve(false);
      options.pushes.push(notice);
      return Promise.resolve(true);
    },
    logger: createNoopLogger(),
    nowMs: options.nowMs,
  };
}

function makeBoardAgent(id: string, status: "waiting" | "error"): { readonly project: ProjectSummary; readonly agent: AgentSummary } {
  const agentId = AgentIdSchema.parse(id);
  const base = {
    id: agentId,
    terminalId: agentId,
    projectId: OTHER_PROJECT_ID,
    machineCode: "m1",
    machineLabel: "local",
    name: "worker-one",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code" as const,
    statusSince: new Date(NOW).toISOString(),
    activity: null,
    turnSeq: 1,
  };
  const agent: AgentSummary = status === "waiting"
    ? { ...base, status: "waiting", waitingKind: "approval" }
    : { ...base, status: "error", waitingKind: null };
  return {
    project: { kind: "other", id: OTHER_PROJECT_ID, machineCode: null, name: "Other" },
    agent,
  };
}

describe("watchdog patrol owner push deferral and deep link", () => {
  it("defers watchdog owner push when a terminal just entered waiting or error", async () => {
    const state = createWatchdogPatrolState();
    const pushes: WatchdogPushNotice[] = [];
    const terminal = makeTerminal("t-wait", { status_ms: NOW });

    await runWholeMachinePatrol(makePatrolDeps({ nowMs: NOW, state, pushes }), [terminal], []);
    expect(pushes).toHaveLength(0);

    await runWholeMachinePatrol(makePatrolDeps({ nowMs: NOW + 4 * MIN, state, pushes }), [terminal], []);
    expect(pushes).toHaveLength(0);
  });

  it("retries once after wait deadline when delivery fails and tracks first-seen time when status_ms is null", async () => {
    const state = createWatchdogPatrolState();
    const pushes: WatchdogPushNotice[] = [];
    const terminal = makeTerminal("t-null-ts", { status_ms: null });

    await runWholeMachinePatrol(makePatrolDeps({ nowMs: NOW, state, pushes, failPush: true }), [terminal], []);
    expect(pushes).toHaveLength(0);

    await runWholeMachinePatrol(makePatrolDeps({ nowMs: NOW + 4 * MIN, state, pushes, failPush: true }), [terminal], []);
    expect(pushes).toHaveLength(0);

    await runWholeMachinePatrol(makePatrolDeps({ nowMs: NOW + 5 * MIN, state, pushes, failPush: false }), [terminal], []);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.agentId).toBe("m1:t-null-ts");

    await runWholeMachinePatrol(makePatrolDeps({ nowMs: NOW + 6 * MIN, state, pushes, failPush: false }), [terminal], []);
    expect(pushes).toHaveLength(1);
  });

  it("builds direct conversation url with agentId and focus in sendWatchdogPush", async () => {
    const harness = startAlerts();
    harness.subscribe(PHONE);
    harness.board.reconcile([
      makeBoardAgent("m1:t-link", "waiting"),
      makeBoardAgent("m1:t-err", "error"),
    ]);

    const okWaiting = await harness.service.sendWatchdogPush?.({
      title: "orca-board",
      body: "worker-one waiting",
      tag: "watchdog:t-link",
      agentId: "m1:t-link",
      agentName: "worker-one",
      reasonKind: "approval_prompt",
      statusMs: NOW,
      statusState: "blocked",
      lastOutputMs: NOW,
    });
    expect(okWaiting).toBe(true);

    const okError = await harness.service.sendWatchdogPush?.({
      title: "orca-board",
      body: "worker-one error",
      tag: "watchdog:t-err",
      agentId: "m1:t-err",
      agentName: "worker-one",
      reasonKind: "terminal_error",
      statusMs: NOW,
      statusState: "error",
      lastOutputMs: NOW,
    });
    expect(okError).toBe(true);

    const delivered = harness.deliveredTo();
    expect(delivered).toHaveLength(2);
    expect(delivered[0]?.payload.url).toBe("/?agent=m1%3At-link&focus=waiting");
    expect(delivered[1]?.payload.url).toBe("/?agent=m1%3At-err&focus=error");
  });
});

describe("terminals that report waiting or error without status_ms", () => {
  const LEAD = makeTerminal("t-lead", {
    status: { state: "working", app: "claude-code" },
    labels: { "orca.role": "lead", "orca.name": "lead" },
  });
  const ROSTER: WorkGroupRosterDoc = {
    groupId: "wg-1965-nullts",
    projectId: ProjectIdSchema.parse("repo:0123456789abcdef"),
    issueNumber: 1965,
    issueQueue: [1965],
    completedIssues: [],
    leadTerminalId: "m1:t-lead",
    configVersion: "a".repeat(64),
    createdAt: new Date(NOW - 60 * MIN).toISOString(),
    members: [],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };

  it.each([
    { what: "helper of a product AI", parent: "t-lead", wakes: [0] },
    { what: "self-opened AI", parent: null, wakes: [] },
  ])("$what: the wait counts from the first sighting, one push at 5 minutes and none after", async ({ parent, wakes }) => {
    const state = createWatchdogPatrolState();
    const terminal = makeTerminal("t-null-ts", { parent, status_ms: null });
    const pushedAt: number[] = [];
    const wokenAt: number[] = [];
    for (let minute = 0; minute <= 15; minute += 1) {
      const pushes: WatchdogPushNotice[] = [];
      await runWholeMachinePatrol({
        ...makePatrolDeps({ nowMs: NOW + minute * MIN, state, pushes }),
        herdrDispatch: { sendToTerminal: () => { wokenAt.push(minute); return Promise.resolve({ turn: 0 }); } },
      }, [LEAD, terminal], [ROSTER]);
      pushedAt.push(...pushes.map(() => minute));
    }
    expect({ pushedAt, wokenAt }).toEqual({ pushedAt: [5], wokenAt: wakes });
  });
});
