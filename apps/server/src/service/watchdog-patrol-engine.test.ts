import { ListAgentsOutputSchema, OTHER_PROJECT_ID, type AgentWaitingOn, type ListAgentsOutput } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createWatchdogPatrolState, runWholeMachinePatrol, type WatchdogPushNotice } from "./watchdog-patrol.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 26, 10);
const iso = (ms: number): string => new Date(ms).toISOString();

function claudeTerminal(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address,
    parent: null,
    labels: {},
    argv: ["claude"],
    cwd: "/work/repo",
    state: "live",
    title: "",
    turn: 0,
    reported: true,
    created_ms: NOW - 180 * MIN,
    status_ms: NOW - 25 * MIN,
    pid: 100,
    status: { state: "working", app: "claude-code" },
    ...patch,
  };
}

function boardOutput(agents: readonly { readonly address: string; readonly lastActivityAt?: string; readonly waitingOn?: AgentWaitingOn }[]): ListAgentsOutput {
  return ListAgentsOutputSchema.parse({
    serverTime: iso(NOW),
    latestSeq: 0,
    stallMinutes: 20,
    projects: agents.length === 0 ? [] : [{
      kind: "other",
      id: OTHER_PROJECT_ID,
      machineCode: null,
      name: "Other",
      agents: agents.map(({ address, ...rest }) => ({
        id: `m1:${address}`,
        terminalId: `m1:${address}`,
        projectId: OTHER_PROJECT_ID,
        machineCode: "m1",
        machineLabel: "local",
        name: address,
        parentTerminalId: null,
        roleLabel: null,
        groupLabel: null,
        provider: "claude_code",
        status: "working",
        waitingKind: null,
        statusSince: iso(NOW - 25 * MIN),
        activity: null,
        turnSeq: 0,
        ...rest,
      })),
    }],
  });
}

function makeDeps(options: {
  readonly nowMs: number;
  readonly cpuActive?: boolean;
  readonly agents?: readonly { readonly address: string; readonly lastActivityAt?: string; readonly waitingOn?: AgentWaitingOn }[];
  readonly state?: ReturnType<typeof createWatchdogPatrolState>;
  readonly pushes?: WatchdogPushNotice[];
  readonly sent?: { readonly terminal: string; readonly text: string }[];
}) {
  const pushes = options.pushes ?? [];
  const sent = options.sent ?? [];
  return {
    pushes,
    sent,
    deps: {
      herdrClient: {
        listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
        readTerminalScreen: () => Promise.resolve({ text: "working", complete: true, how: "tail" as const, why: null }),
      },
      herdrDispatch: {
        sendToTerminal: (params: { readonly terminal: string; readonly text: string }) => {
          sent.push(params);
          return Promise.resolve({ turn: 0 });
        },
      },
      boardService: {
        listMachineStates: () => [],
        listAgents: () => boardOutput(options.agents ?? []),
      },
      cpuProbe: {
        sample: (roots: readonly unknown[]) => Promise.resolve(roots.map(() => ({
          active: options.cpuActive ?? false,
          summary: options.cpuActive === true ? "busy" : "idle",
          processes: [],
        }))),
      },
      limits: {
        stallMinutes: 20,
        backgroundWaitMinutes: 60,
        liaisonWaitMinutes: 20,
      },
      state: options.state ?? createWatchdogPatrolState(),
      pushOwner: (notice: WatchdogPushNotice) => {
        pushes.push(notice);
        return Promise.resolve(true);
      },
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      nowMs: options.nowMs,
    },
  };
}

it("local terminal silent for 20m while running a command does not notify; at 60m notifies once", async () => {
  const state = createWatchdogPatrolState();
  const pushes: WatchdogPushNotice[] = [];
  const terminal = claudeTerminal("t-busy", {
    status_ms: NOW - 60 * MIN,
    labels: { "orca.name": "local-busy" },
    records: { bg1: { state: "working", app: "claude-code", title: "pnpm test" } },
  });

  const at20 = makeDeps({ nowMs: NOW - 40 * MIN, cpuActive: true, state, pushes });
  await runWholeMachinePatrol(at20.deps, [terminal], []);
  expect(pushes).toEqual([]);

  const at59 = makeDeps({ nowMs: NOW - MIN, cpuActive: true, state, pushes });
  await runWholeMachinePatrol(at59.deps, [terminal], []);
  expect(pushes).toEqual([]);

  const at60 = makeDeps({ nowMs: NOW, cpuActive: true, state, pushes });
  await runWholeMachinePatrol(at60.deps, [terminal], []);
  expect(pushes).toHaveLength(1);
  expect(pushes[0]?.body).toContain("local-busy");

  const at65 = makeDeps({ nowMs: NOW + 5 * MIN, cpuActive: true, state, pushes });
  await runWholeMachinePatrol(at65.deps, [terminal], []);
  expect(pushes).toHaveLength(1);
});

it("terminals waiting on merge queue or children do not notify even past 60m", async () => {
  const since = iso(NOW - 90 * MIN);
  const terminals = [
    claudeTerminal("t-merge", { status_ms: NOW - 90 * MIN, labels: { "orca.name": "waiting-merge" } }),
    claudeTerminal("t-children", { status_ms: NOW - 90 * MIN, labels: { "orca.name": "waiting-children" } }),
  ];
  const { deps, pushes, sent } = makeDeps({
    nowMs: NOW,
    agents: [
      { address: "t-merge", lastActivityAt: since, waitingOn: { kind: "merge_queue", prNumber: 42, position: 1, since } },
      { address: "t-children", lastActivityAt: since, waitingOn: { kind: "children", names: ["wk1"], count: 1, since } },
    ],
  });

  await runWholeMachinePatrol(deps, terminals, []);
  expect(pushes).toEqual([]);
  expect(sent).toEqual([]);
});
