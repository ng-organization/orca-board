import {
  ListAgentsOutputSchema, MachineCodeSchema, OTHER_PROJECT_ID, ProjectIdSchema,
  type AgentWaitingOn, type ListAgentsOutput, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { TreeProcess } from "../adapters/process-cpu-probe.ts";
import { AGY_QUOTA_BOX, CLAUDE_TRUST } from "../testing/watchdog-screens-1168-test-fixture.ts";
import type { MachineRuntimeInfo } from "./board-machine-registry.ts";
import { createWatchdogPatrolState, runWholeMachinePatrol, type WatchdogPushNotice } from "./watchdog-patrol.ts";
import { createWatchdogSessionEndStore, type WatchdogSessionEndPersistence, type WatchdogSessionEndStore } from "./watchdog-session-end.ts";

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
  readonly cpuSummary?: string;
  readonly processes?: readonly TreeProcess[];
  readonly screens?: Readonly<Record<string, string>>;
  readonly machines?: readonly MachineRuntimeInfo[];
  readonly sessionEndStore?: WatchdogSessionEndStore;
  readonly failSendAddresses?: ReadonlySet<string>;
  readonly failPush?: boolean;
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
        readTerminalScreen: ({ terminal }: { readonly terminal: string }) =>
          Promise.resolve({ text: options.screens?.[terminal] ?? "working", complete: true, how: "tail" as const, why: null }),
      },
      herdrDispatch: {
        sendToTerminal: (params: { readonly terminal: string; readonly text: string }) => {
          if (options.failSendAddresses?.has(params.terminal) === true) {
            return Promise.reject(new Error("dispatch_failed"));
          }
          sent.push(params);
          return Promise.resolve({ turn: 0 });
        },
      },
      boardService: {
        listMachineStates: () => [...(options.machines ?? [])],
        listAgents: () => boardOutput(options.agents ?? []),
      },
      cpuProbe: {
        sample: (roots: readonly unknown[]) => Promise.resolve(roots.map(() => ({
          active: options.cpuActive ?? false,
          summary: options.cpuSummary ?? (options.cpuActive === true ? "busy" : "idle"),
          processes: [...(options.processes ?? [])],
        }))),
      },
      limits: {
        stallMinutes: 20,
        backgroundWaitMinutes: 60,
        liaisonWaitMinutes: 20,
      },
      state: options.state ?? createWatchdogPatrolState(),
      ...(options.sessionEndStore !== undefined ? { sessionEndStore: options.sessionEndStore } : {}),
      pushOwner: (notice: WatchdogPushNotice) => {
        if (options.failPush === true) return Promise.resolve(false);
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

it("two helpers stalled at the same timestamp under one product lead each wake the lead once", async () => {
  const stalledAt = NOW - 25 * MIN;
  const roster: WorkGroupRosterDoc = {
    groupId: "wg-1965-dedupe",
    projectId: ProjectIdSchema.parse("repo:0123456789abcdef"),
    issueNumber: 1965,
    issueQueue: [1965],
    completedIssues: [],
    leadTerminalId: "t-lead",
    configVersion: "a".repeat(64),
    createdAt: iso(NOW - 60 * MIN),
    members: [],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
  const terminals = [
    claudeTerminal("t-lead", { status_ms: NOW - MIN, labels: { "orca.name": "lead-dedupe" } }),
    claudeTerminal("t-helper-1", { parent: "t-lead", status_ms: stalledAt, labels: { "orca.name": "helper-one" } }),
    claudeTerminal("t-helper-2", { parent: "t-lead", status_ms: stalledAt, labels: { "orca.name": "helper-two" } }),
  ];
  const state = createWatchdogPatrolState();
  const pushes: WatchdogPushNotice[] = [];
  const sent: { readonly terminal: string; readonly text: string }[] = [];

  const first = makeDeps({ nowMs: NOW, state, pushes, sent });
  await runWholeMachinePatrol(first.deps, terminals, [roster]);

  expect(sent).toHaveLength(2);
  expect(sent.every((item) => item.terminal === "t-lead")).toBe(true);
  expect(sent.some((item) => item.text.includes("helper-one"))).toBe(true);
  expect(sent.some((item) => item.text.includes("helper-two"))).toBe(true);
  expect(pushes).toEqual([]);

  const second = makeDeps({ nowMs: NOW + MIN, state, pushes, sent });
  await runWholeMachinePatrol(second.deps, terminals, [roster]);
  expect(sent).toHaveLength(2);
});

it("性质：多层父子归属不变式（脚本后代一律忽略；远端花名册、旁活与产品对接的多层帮手一律叫醒最近存活上级）", async () => {
  const proj = ProjectIdSchema.parse("repo:0123456789abcdef");
  const remoteMachine: MachineRuntimeInfo = {
    machineCode: MachineCodeSchema.parse("m2"),
    hcMachineName: "box",
    hcMachineId: "core-box",
    hcSession: "",
    host: "box",
    target: "box",
    state: "connected",
  };
  const remoteRoster: WorkGroupRosterDoc = {
    groupId: "wg-1965-remote",
    projectId: proj,
    issueNumber: 1965,
    issueQueue: [1965],
    completedIssues: [],
    leadTerminalId: "m2:t-rlead",
    configVersion: "a".repeat(64),
    createdAt: iso(NOW - 120 * MIN),
    members: [],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
  const stalledAt = NOW - 65 * MIN;
  const terminals: readonly HerdrTerminal[] = [
    claudeTerminal("t-liaison", { status_ms: NOW - MIN, labels: { "orca.role": "liaison", "orca.project": proj, "orca.name": "prod-liaison" } }),
    claudeTerminal("t-liaison-h1", { parent: "t-liaison", status_ms: NOW - MIN, labels: { "orca.name": "liaison-h1" } }),
    claudeTerminal("t-liaison-h2", { parent: "t-liaison-h1", status_ms: stalledAt, labels: { "orca.name": "liaison-h2" } }),
    claudeTerminal("box/t-rlead", { status_ms: stalledAt, labels: { group: "wg-1965-remote", "orca.role": "lead", "orca.project": proj, "orca.name": "remote-lead" } }),
    claudeTerminal("box/t-rh1", { parent: "box/t-rlead", status_ms: NOW - MIN, labels: { "orca.name": "remote-h1" } }),
    claudeTerminal("box/t-rh2", { parent: "box/t-rh1", status_ms: stalledAt, labels: { "orca.name": "remote-h2" } }),
    claudeTerminal("t-side", { status_ms: NOW - MIN, labels: { group: "side", "orca.managed": "1", "orca.side": "1", "orca.project": proj, "orca.name": "side-root" } }),
    claudeTerminal("t-side-h1", { parent: "t-side", status_ms: stalledAt, labels: { "orca.name": "side-h1" } }),
    claudeTerminal("t-script", { status_ms: NOW - MIN, labels: { "orca.scripted": "1", "orca.name": "script-root" } }),
    claudeTerminal("t-script-h1", { parent: "t-script", status_ms: NOW - MIN, labels: { "orca.name": "script-h1" } }),
    claudeTerminal("t-script-h2", { parent: "t-script-h1", status_ms: stalledAt, labels: { "orca.name": "script-h2" } }),
  ];
  const { deps, pushes, sent } = makeDeps({ nowMs: NOW, machines: [remoteMachine] });
  await runWholeMachinePatrol(deps, terminals, [remoteRoster]);

  expect(pushes, "脚本后代与有存活上级的多层产品帮手/远端组长均不得误推手机").toEqual([]);
  expect(sent.some((m) => m.terminal === "t-liaison-h1" && m.text.includes("liaison-h2"))).toBe(true);
  expect(sent.some((m) => m.terminal === "t-liaison" && m.text.includes("remote-lead"))).toBe(true);
  expect(sent.some((m) => m.terminal === "box/t-rh1" && m.text.includes("remote-h2"))).toBe(true);
  expect(sent.some((m) => m.terminal === "t-side" && m.text.includes("side-h1"))).toBe(true);
  expect(sent.some((m) => m.text.includes("script-h2"))).toBe(false);
});

it("送达失败下一轮补送、信任框跨 180 秒不重发、对接后台采样抖动仍满 20 分钟才推、收尾后重启再崩照推且叫醒带齐证据", async () => {
  const proj = ProjectIdSchema.parse("repo:0123456789abcdef");
  const roster: WorkGroupRosterDoc = {
    groupId: "wg-1965-retry1",
    projectId: proj,
    issueNumber: 1965,
    issueQueue: [1965],
    completedIssues: [],
    leadTerminalId: "t-lead",
    configVersion: "a".repeat(64),
    createdAt: iso(NOW - 120 * MIN),
    members: [{ terminalId: "m1:t-trust", address: "t-trust", role: "worker", deliveredReportSeq: 0, aiProgram: "claude", model: "claude-sonnet-5-5" }],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
  const state = createWatchdogPatrolState();
  const sessionEndStore = createWatchdogSessionEndStore();
  const pushes: WatchdogPushNotice[] = [];
  const sent: { readonly terminal: string; readonly text: string }[] = [];
  const screens = { "t-trust": CLAUDE_TRUST };
  const waitProc: readonly TreeProcess[] = [{ pid: 101, ppid: 100, argv: ["orca-heavy", "pnpm", "test"] }];
  const baseTerminals = (exitTerminal: HerdrTerminal): readonly HerdrTerminal[] => [
    claudeTerminal("t-lead", { status_ms: NOW - MIN, labels: { "orca.name": "lead-r" } }),
    claudeTerminal("t-trust", {
      parent: "t-lead",
      created_ms: NOW - 30_000,
      status_ms: NOW - 30_000,
      status: { state: "blocked", app: "claude-code", kind: "permission", msg: "trust this folder" },
      labels: { "orca.name": "worker-trust" },
    }),
    claudeTerminal("t-helper-bg", { parent: "t-lead", status_ms: NOW - 61 * MIN, labels: { "orca.name": "helper-bg" } }),
    claudeTerminal("t-liaison", { status_ms: NOW - 61 * MIN, labels: { "orca.role": "liaison", "orca.project": proj, "orca.name": "liaison-jitter" } }),
    exitTerminal,
  ];
  const managedLabels = { "orca.managed": "1", "orca.provider": "claude_code", "orca.name": "reused-claude" };
  sessionEndStore.record("m1:t-reused", "clear");

  const r1 = makeDeps({
    nowMs: NOW, state, sessionEndStore, pushes, sent, screens,
    cpuActive: true, cpuSummary: "cpu 42.0%", processes: waitProc,
    failSendAddresses: new Set(["t-lead"]), failPush: true,
  });
  await runWholeMachinePatrol(r1.deps, baseTerminals(claudeTerminal("t-reused", { status: null, reported: true, labels: managedLabels })), [roster]);
  expect(sent.filter((m) => m.terminal === "t-lead")).toHaveLength(0);
  expect(sent.filter((m) => m.terminal === "t-liaison")).toHaveLength(1);
  expect(pushes).toHaveLength(0);

  const r2 = makeDeps({
    nowMs: NOW + MIN, state, sessionEndStore, pushes, sent, screens,
    cpuActive: false, cpuSummary: "cpu 0.0%", processes: [],
  });
  await runWholeMachinePatrol(r2.deps, baseTerminals(claudeTerminal("t-reused", { status: { state: "working", app: "claude-code" }, status_ms: NOW + MIN, labels: managedLabels })), [roster]);
  const leadMsgsAfterRecovery = sent.filter((m) => m.terminal === "t-lead");
  expect(leadMsgsAfterRecovery, "送达失败未记成已送，下一轮补送").toHaveLength(2);
  expect(pushes.some((p) => p.body.includes("liaison-jitter")), "对接 wake_self 后仅过 1 分钟采样空闲绝不得提前推手机").toBe(false);

  const r3 = makeDeps({
    nowMs: NOW + 5 * MIN, state, sessionEndStore, pushes, sent, screens,
    cpuActive: true, cpuSummary: "cpu 38.0%", processes: waitProc,
  });
  await runWholeMachinePatrol(r3.deps, baseTerminals(claudeTerminal("t-reused", { status: null, reported: true, status_ms: NOW + 4 * MIN, labels: managedLabels })), [roster]);
  expect(sent.filter((m) => m.terminal === "t-lead" && m.text.includes("worker-trust")), "信任框跨过 180 秒不得重复叫醒第二次").toHaveLength(1);

  const r4 = makeDeps({
    nowMs: NOW + 20 * MIN, state, sessionEndStore, pushes, sent, screens,
    cpuActive: true, cpuSummary: "cpu 38.0%", processes: waitProc,
  });
  await runWholeMachinePatrol(r4.deps, baseTerminals(claudeTerminal("t-reused", { status: null, reported: true, status_ms: NOW + 4 * MIN, labels: managedLabels })), [roster]);
  expect(pushes.filter((p) => p.body.includes("liaison-jitter")), "满 20 分钟推对接一次").toHaveLength(1);
  expect(pushes.filter((p) => p.body.includes("reused-claude")), "重启新会话后再崩溃不被旧 clear 吞掉").toHaveLength(1);

  const bgWake = sent.find((m) => m.terminal === "t-lead" && m.text.includes("helper-bg"))?.text ?? "";
  expect(bgWake, "叫醒消息必须带上 CPU 摘要证据").toContain("cpu");
  expect(bgWake, "叫醒消息必须带上在等什么的证据").toContain("orca-heavy");
});

it("多项目对接隔离、禁向脚本对接发话与脚本现任对接异常退出推手机", async () => {
  const projA = ProjectIdSchema.parse("repo:aaaaaaaaaaaaaaaa");
  const projB = ProjectIdSchema.parse("repo:bbbbbbbbbbbbbbbb");
  const rosterB: WorkGroupRosterDoc = {
    groupId: "wg-1965-projb1",
    projectId: projB,
    issueNumber: 1965,
    issueQueue: [1965],
    completedIssues: [],
    leadTerminalId: "t-lead-b",
    configVersion: "a".repeat(64),
    createdAt: iso(NOW - 60 * MIN),
    members: [],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
  const terminals: readonly HerdrTerminal[] = [
    claudeTerminal("t-liaison-a", { status_ms: NOW - MIN, labels: { "orca.role": "liaison", "orca.project": projA, "orca.name": "liaison-a" } }),
    claudeTerminal("t-liaison-b-script", {
      status_ms: NOW - MIN,
      labels: { "orca.role": "liaison", project: projB, "orca.scripted": "1", "orca.name": "liaison-b-script" },
    }),
    claudeTerminal("t-lead-b", { status_ms: NOW - 30 * MIN, labels: { group: "wg-1965-projb1", "orca.role": "lead", "orca.project": projB, "orca.name": "lead-b" } }),
    claudeTerminal("t-liaison-crashed", {
      state: "finished",
      exit_code: 1,
      reason: "exited",
      finished_ms: NOW - 2 * MIN,
      status: null,
      labels: { "orca.role": "liaison", project: "proj-c", "orca.scripted": "1", "orca.name": "liaison-crashed" },
    }),
  ];
  const { deps, pushes, sent } = makeDeps({ nowMs: NOW });
  await runWholeMachinePatrol(deps, terminals, [rosterB]);

  expect(sent.filter((m) => m.terminal === "t-liaison-a"), "项目 B 组长不得跨项目叫醒项目 A 的对接").toEqual([]);
  expect(sent.filter((m) => m.terminal === "t-liaison-b-script"), "不得往脚本起的对接终端里发话").toEqual([]);
  expect(pushes.some((p) => p.body.includes("lead-b")), "同项目仅有脚本对接无法发话时退回推手机").toBe(true);
  expect(pushes.some((p) => p.body.includes("liaison-crashed")), "脚本起的现任对接崩溃退出必须推手机").toBe(true);
});

it("整个终端都没了的算被人关掉：自己开的 AI 和它的帮手，终端以非零退出码结束也不推", async () => {
  const gone = { state: "finished", exit_code: 1, reason: "exited", finished_ms: NOW - MIN, status: null } as const;
  const terminals = [
    claudeTerminal("t-solo-gone", { ...gone, labels: { "orca.name": "solo-gone" } }),
    claudeTerminal("t-owner-main", { status_ms: NOW - MIN, labels: { "orca.name": "owner-main" } }),
    claudeTerminal("t-helper-gone", { ...gone, parent: "t-owner-main", labels: { "orca.name": "helper-gone" } }),
  ];
  const { deps, pushes } = makeDeps({ nowMs: NOW });
  await runWholeMachinePatrol(deps, terminals, []);
  expect(pushes.map((push) => push.body)).toEqual([]);
});

it("整个终端都没了的算被人关掉：上级也没了、查不到归属的帮手，终端以非零退出码结束同样不推", async () => {
  const gone = { state: "finished", exit_code: 1, reason: "exited", finished_ms: NOW - MIN, status: null } as const;
  const terminals = [
    claudeTerminal("t-owner-gone", { ...gone, labels: { "orca.name": "owner-gone" } }),
    claudeTerminal("t-helper-with-owner", { ...gone, parent: "t-owner-gone", labels: { "orca.name": "helper-with-owner" } }),
    claudeTerminal("t-helper-lost", { ...gone, parent: "t-deleted", labels: { "orca.name": "helper-lost" } }),
  ];
  const { deps, pushes } = makeDeps({ nowMs: NOW });
  await runWholeMachinePatrol(deps, terminals, []);
  expect(pushes.map((push) => push.body)).toEqual([]);
});

const BACK_AT_SHELL: Partial<HerdrTerminal> = { status: null, reported: true, foreground: { pid: 201, name: "zsh", argv: ["-zsh"], cwd: "/work/repo" } };

it("终端还在的意外退出隔一轮再确认：头一轮不推，下一轮还这样才推", async () => {
  const terminal = claudeTerminal("t-crashed", { ...BACK_AT_SHELL, labels: { "orca.managed": "1", "orca.provider": "claude_code", "orca.name": "claude-crashed" } });
  const state = createWatchdogPatrolState();
  const pushes: WatchdogPushNotice[] = [];
  await runWholeMachinePatrol(makeDeps({ nowMs: NOW, state, pushes }).deps, [terminal], []);
  expect(pushes).toEqual([]);
  await runWholeMachinePatrol(makeDeps({ nowMs: NOW + MIN, state, pushes }).deps, [terminal], []);
  expect(pushes.map((push) => push.agentName)).toEqual(["claude-crashed"]);
});

it("清空对话后接着干活、中途后台重启过：旧的收尾记录不再算数，再崩照推", async () => {
  const saved = new Map<string, ReturnType<WatchdogSessionEndPersistence["listAll"]>[number]>();
  const persistence: WatchdogSessionEndPersistence = {
    listAll: () => [...saved.values()],
    upsert: (entry) => { saved.set(entry.terminalKey, entry); },
    remove: (terminalKey) => { saved.delete(terminalKey); },
  };
  const labels = { "orca.managed": "1", "orca.provider": "claude_code", "orca.name": "claude-cleared" };
  const before = createWatchdogSessionEndStore(persistence);
  before.record("m1:t-cleared", "clear", NOW - MIN);
  await runWholeMachinePatrol(makeDeps({ nowMs: NOW, sessionEndStore: before }).deps, [claudeTerminal("t-cleared", { status_ms: NOW, labels })], []);

  const sessionEndStore = createWatchdogSessionEndStore(persistence);
  const state = createWatchdogPatrolState();
  const pushes: WatchdogPushNotice[] = [];
  const crashed = claudeTerminal("t-cleared", { ...BACK_AT_SHELL, status_ms: NOW + MIN, labels });
  for (const nowMs of [NOW + 2 * MIN, NOW + 3 * MIN]) await runWholeMachinePatrol(makeDeps({ nowMs, state, pushes, sessionEndStore }).deps, [crashed], []);
  expect(pushes.map((push) => push.agentName)).toEqual(["claude-cleared"]);
});

it("标签写明不是 Claude 的 AI 退回 shell：没有收尾钩子、分不开，不推意外退出", async () => {
  const terminals = ["antigravity", "codex"].map((provider) =>
    claudeTerminal(`t-${provider}`, { ...BACK_AT_SHELL, argv: ["-zsh"], labels: { "orca.managed": "1", "orca.provider": provider, "orca.name": provider } }));
  const state = createWatchdogPatrolState();
  const pushes: WatchdogPushNotice[] = [];
  for (const nowMs of [NOW, NOW + MIN]) await runWholeMachinePatrol(makeDeps({ nowMs, state, pushes }).deps, terminals, []);
  expect(pushes.map((push) => push.agentName)).toEqual([]);
});

it("第 134 条：产品帮手停在信任框、额度框上，先叫上级，满 5 分钟才推手机一次", async () => {
  const roster: WorkGroupRosterDoc = {
    groupId: "wg-1965-boxes1", projectId: ProjectIdSchema.parse("repo:0123456789abcdef"), issueNumber: 1965, issueQueue: [1965], completedIssues: [],
    leadTerminalId: "t-lead", configVersion: "a".repeat(64), createdAt: iso(NOW - 60 * MIN),
    members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
  };
  const terminals = [
    claudeTerminal("t-lead", { status_ms: NOW, labels: { "orca.name": "lead-boxes" } }),
    claudeTerminal("t-trust", { parent: "t-lead", status_ms: NOW, labels: { "orca.name": "helper-trust" } }),
    claudeTerminal("t-quota", { parent: "t-lead", argv: ["agy"], status: { state: "working", app: "agy" }, status_ms: NOW, labels: { "orca.name": "helper-quota" } }),
  ];
  const state = createWatchdogPatrolState();
  const pushes: WatchdogPushNotice[] = [];
  const sent: { readonly terminal: string; readonly text: string }[] = [];
  const pushedAfter = async (minutes: number): Promise<readonly (string | undefined)[]> => {
    const screens = { "t-trust": CLAUDE_TRUST, "t-quota": AGY_QUOTA_BOX };
    await runWholeMachinePatrol(makeDeps({ nowMs: NOW + minutes * MIN, state, pushes, sent, screens }).deps, terminals, [roster]);
    return pushes.map((push) => push.agentName);
  };
  expect(await pushedAfter(0)).toEqual([]);
  expect(sent.map((message) => message.terminal)).toEqual(["t-lead", "t-lead"]);
  expect(await pushedAfter(4)).toEqual([]);
  expect(await pushedAfter(5)).toEqual(["helper-trust", "helper-quota"]);
  expect(await pushedAfter(6)).toHaveLength(2);
});

it("没动静报过以后，同一次状态里又停在额度框：具体原因照样再报", async () => {
  const terminal = claudeTerminal("t-solo", { argv: ["agy"], status: { state: "working", app: "agy" }, labels: { "orca.name": "solo-then-quota" } });
  const state = createWatchdogPatrolState();
  const pushes: WatchdogPushNotice[] = [];
  await runWholeMachinePatrol(makeDeps({ nowMs: NOW, state, pushes }).deps, [terminal], []);
  await runWholeMachinePatrol(makeDeps({ nowMs: NOW + MIN, state, pushes, screens: { "t-solo": AGY_QUOTA_BOX } }).deps, [terminal], []);
  expect(pushes.map((push) => push.reasonKind)).toEqual(["silent_timeout", "quota_prompt"]);
});

it("停下等自己的后台：没动静报过以后有过新输出、又没动静满一小时，再报一次；没有新输出不再报", async () => {
  const terminal = claudeTerminal("t-parked", {
    status: { state: "done", app: "claude-code" }, status_ms: NOW - 61 * MIN, labels: { "orca.name": "parked" },
    records: { bg1: { state: "working", app: "claude-code", title: "pnpm test" } },
  });
  const state = createWatchdogPatrolState();
  const pushes: WatchdogPushNotice[] = [];
  const patrolAt = (nowMs: number, activeMs: number): Promise<number> =>
    runWholeMachinePatrol(makeDeps({ nowMs, state, pushes, agents: [{ address: "t-parked", lastActivityAt: iso(activeMs) }] }).deps, [terminal], []);
  await patrolAt(NOW, NOW - 61 * MIN);
  await patrolAt(NOW + MIN, NOW - 61 * MIN);
  expect(pushes).toHaveLength(1);
  await patrolAt(NOW + 70 * MIN, NOW + 5 * MIN);
  expect(pushes).toHaveLength(2);
});

it("在干活时报过额度，随后状态才变成出错、带上新的时刻：算同一次，不再推", async () => {
  const labels = { "orca.name": "quota-late-error" };
  const screens = { "t-solo": AGY_QUOTA_BOX };
  const state = createWatchdogPatrolState();
  const pushes: WatchdogPushNotice[] = [];
  const working = claudeTerminal("t-solo", { argv: ["agy"], status: { state: "working", app: "agy" }, status_ms: NOW - MIN, labels });
  const failed = { ...working, status: { state: "error", app: "agy", msg: "quota exhausted" }, status_ms: NOW + MIN } as const;
  await runWholeMachinePatrol(makeDeps({ nowMs: NOW, state, pushes, screens }).deps, [working], []);
  await runWholeMachinePatrol(makeDeps({ nowMs: NOW + 2 * MIN, state, pushes, screens }).deps, [failed], []);
  expect(pushes.map((push) => push.reasonKind)).toEqual(["quota_prompt"]);
});
