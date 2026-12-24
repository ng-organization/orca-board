import {
  AgentIdSchema,
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type AccountBindingEntry,
  type AiProgramEntry,
  type ListQuotaOutput,
  type RoleEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrRunParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import {
  QuotaRelaunchThrottle,
  buildLeadTakeoverPrompt,
  relaunchQuotaExhaustedLead,
} from "./work-group-supervisor-relaunch.ts";
import { createAccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { selectAccountForRole } from "./work-group-account-select.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import type { LeadLauncher } from "./work-group-lead-launch.ts";
import type { LeadRelaunchWiring } from "./work-group-lead-relaunch-launch.ts";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const GROUP = "wg-1029-relxt1";
const OLD_LEAD = "t-lead";

const CLAUDE_PROGRAM: AiProgramEntry = {
  id: "claude",
  mode: "cli",
  defaultMachine: "m1",
  adapter: "builtin:claude_code",
  command: ["claude"],
  modelVendorRules: { claude: "anthropic" },
  statusReporting: "osc7501",
};

const LEAD_ROLE: RoleEntry = {
  id: "lead",
  layer: 1,
  displayName: "负责人",
  summary: "带组推进工单",
  invocation: "cli",
  aiProgram: "claude",
  model: "claude-opus-test",
  accountAlias: "claude-a",
  machine: "m1",
  canSpawnChildren: true,
  mustDifferVendorFrom: [],
  escalateQuestionsToParent: false,
  toolPolicy: "worker",
};

const bind = (accountAlias: string): AccountBindingEntry => ({
  machineId: "m1",
  accountAlias,
  adapter: "cswap",
  accountRef: `ref-${accountAlias}`,
});

function makeRoster(leadTerminalId = OLD_LEAD): WorkGroupRosterDoc {
  return {
    groupId: GROUP,
    projectId: "repo:abcdef0123456789",
    issueNumber: 1029,
    issueQueue: [],
    completedIssues: [],
    leadTerminalId,
    configVersion: "a".repeat(64),
    createdAt: new Date(NOW - 120_000).toISOString(),
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
    members: [],
  };
}

function makeTerminal(address: string, account: string): HerdrTerminal {
  return {
    address,
    name: address,
    parent: null,
    labels: { group: GROUP, "orca.role": "lead", "orca.account": account },
    argv: ["claude"],
    cwd: "/work/fake-repo",
    state: "live",
    created_ms: NOW - 120_000,
    title: "",
    turn: 1,
    reported: true,
    status: { state: "error", msg: "quota limit reached" },
    status_ms: NOW - 10_000,
  };
}

interface TestQuotaSpec {
  readonly shortName: string;
  readonly five: number | "unavailable" | "not_reported";
  readonly seven: number | "unavailable" | "not_reported";
  readonly disabled?: boolean;
}

function makeWindow(spec: number | "unavailable" | "not_reported"): ListQuotaOutput["providers"][number]["accounts"][number]["fiveHour"] {
  if (spec === "unavailable") return { status: "unavailable", reason: "no_data" };
  if (spec === "not_reported") return { status: "not_reported" };
  return { status: "measured", usedPct: spec, resetsAt: null };
}

function makeQuota(entries: readonly TestQuotaSpec[]): ListQuotaOutput {
  const at = new Date(NOW).toISOString();
  return {
    fetchedAt: at,
    cacheTtlSeconds: 300,
    nextManualRefreshAt: null,
    providers: [{
      provider: "claude_code",
      status: "ok",
      unavailableReason: null,
      dataUpdatedAt: at,
      accounts: entries.map((entry, idx) => ({
        accountId: String(10 + idx),
        slotNumber: 10 + idx,
        shortName: entry.shortName,
        active: idx === 0,
        disabled: entry.disabled === true,
        planLabel: "Max",
        fiveHour: makeWindow(entry.five),
        sevenDay: makeWindow(entry.seven),
        extraPools: [],
        status: "ok",
        unavailableReason: null,
        dataUpdatedAt: at,
        lastKnownAt: at,
        retryAt: null,
      })),
    }],
  };
}

async function setupHarness(rosterLeadId = OLD_LEAD): Promise<{ readonly core: FakeWorkGroupCore; readonly steps: string[]; readonly runTerminal: (params: HerdrRunParams) => Promise<HerdrTerminal> }> {
  const core = new FakeWorkGroupCore("/work/fake-repo");
  core.writeDocDirect(workGroupRosterDocName(GROUP), makeRoster(rosterLeadId));
  await core.addTerminal(OLD_LEAD, { group: GROUP, "orca.role": "lead", "orca.account": "claude-a" });
  const steps: string[] = [];
  const runTerminal = async (params: HerdrRunParams): Promise<HerdrTerminal> => {
    steps.push("runTerminal");
    await core.addTerminal("t-new1", params.labels ?? {});
    return makeTerminal("t-new1", params.labels?.["orca.account"] ?? "claude-b");
  };
  return { core, steps, runTerminal };
}

/** 第一次起负责人那几步的替身：不写文件，只把账号包到命令上；凭证服务是内存里真的那个。 */
function withLaunchWiring<T extends { readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort }>(input: T): T & { readonly launchWiring: LeadRelaunchWiring } {
  const { herdrClient, herdrDispatch } = input;
  const logger = createNoopLogger();
  const board = createMemoryBoard(herdrClient, logger);
  onTestFinished(() => board.close());
  const leadLauncher: LeadLauncher = {
    buildIdentity: () => ({ kind: "standalone_agent", machineCode: "m1", agentId: AgentIdSchema.parse("m1:t-new") }),
    stage: ({ wrapCommand }) => Promise.resolve({
      dirPath: "/tmp/orca-role.unit", credentialFilePath: "", orcaScriptPath: "", settingsFilePath: "", devicePath: "", providerEnv: {}, command: wrapCommand(["claude"]),
    }),
    run: ({ labels }, staged) => herdrDispatch.runTerminal({ argv: staged.command, labels }),
  };
  const cleanupTracker = new WorkGroupCleanupTracker({ herdrClient, authService: board.authService, logger });
  return { ...input, launchWiring: { leadLauncher, authService: board.authService, cleanupTracker, getApiBaseUrl: () => "local-api", logger } };
}

// #1148: the old selectAlternateLeadAccount was replaced by the shared selectAccountForRole; these cases keep
// the original intent (skip the current account, known quota before unknown, load before usage) on the new ranking.
async function pickAlternate(input: {
  readonly current: string;
  readonly bindings: readonly AccountBindingEntry[];
  readonly terminals: readonly HerdrTerminal[];
  readonly quotaOutput?: ListQuotaOutput;
}) {
  const runtime = createAccountSelectionRuntime({ logger: { warn: () => undefined, info: () => undefined }, now: () => NOW });
  const aliases = input.bindings.map((entry) => entry.accountAlias);
  return selectAccountForRole({
    runtime, role: { id: "lead", accountAlias: aliases }, aiProgram: CLAUDE_PROGRAM, model: LEAD_ROLE.model,
    targetMachineId: "m1", targetMachineKey: "m1", localCoreId: null, bindings: input.bindings, aiPrograms: [CLAUDE_PROGRAM], allRoles: [],
    snapshot: { capturedAtMs: NOW, terminals: input.terminals }, excludeAccountAliases: [input.current],
    ...(input.quotaOutput !== undefined ? { quotaOutput: input.quotaOutput } : {}),
  });
}

function bindForQuota(quotaOutput: ListQuotaOutput, aliases: readonly string[]): AccountBindingEntry[] {
  const accounts = quotaOutput.providers[0]?.accounts ?? [];
  return aliases.map((alias) => ({ ...bind(alias), accountRef: accounts.find((acc) => acc.shortName === alias)?.accountId ?? `ref-${alias}` }));
}

it("falls back to configured pool order when no quota data is provided (current account excluded)", async () => {
  const bindings = [bind("claude-a"), bind("claude-b"), bind("claude-c")];
  const next = (current: string) => pickAlternate({ current, bindings, terminals: [] });
  expect(await next("claude-a")).toMatchObject({ ok: true, accountAlias: "claude-b" });
  expect(await next("claude-b")).toMatchObject({ ok: true, accountAlias: "claude-a" });
  expect(await next("claude-c")).toMatchObject({ ok: true, accountAlias: "claude-a" });
});

it("skips disabled accounts, ranks unknown quota after known accounts, and prefers lower load then remaining quota", async () => {
  const quotaOutput = makeQuota([
    { shortName: "claude-a", five: 100, seven: 10 },
    { shortName: "claude-dis", five: 0, seven: 0, disabled: true },
    { shortName: "claude-busy", five: 5, seven: 5 },
    { shortName: "claude-high", five: 70, seven: 20 },
    { shortName: "claude-low", five: 20, seven: 15 },
  ]);
  const all = ["claude-a", "claude-dis", "claude-unknown", "claude-busy", "claude-high", "claude-low"];
  const pick = await pickAlternate({
    current: "claude-a", bindings: bindForQuota(quotaOutput, all), terminals: [makeTerminal("t-busy1", "claude-busy")], quotaOutput,
  });
  expect(pick).toMatchObject({ ok: true, accountAlias: "claude-low" });
  const onlyUnknown = await pickAlternate({
    current: "claude-a", bindings: bindForQuota(quotaOutput, ["claude-a", "claude-unknown", "claude-low"]), terminals: [], quotaOutput,
  });
  expect(onlyUnknown).toMatchObject({ ok: true, accountAlias: "claude-low" });
});

it("prefers known 30% account over accounts with unavailable or not_reported windows", async () => {
  const quotaOutput = makeQuota([
    { shortName: "claude-a", five: 100, seven: 20 },
    { shortName: "claude-unavail", five: "unavailable", seven: "unavailable" },
    { shortName: "claude-noreport", five: "not_reported", seven: "not_reported" },
    { shortName: "claude-30", five: 30, seven: 10 },
  ]);
  const pick = await pickAlternate({
    current: "claude-a", bindings: bindForQuota(quotaOutput, ["claude-a", "claude-unavail", "claude-noreport", "claude-30"]), terminals: [], quotaOutput,
  });
  expect(pick).toMatchObject({ ok: true, accountAlias: "claude-30" });
});

it("a previous lead that cannot be stopped keeps the group: the replacement is stopped and the roster points back", async () => {
  const h = await setupHarness(OLD_LEAD);
  const out = await relaunchQuotaExhaustedLead(withLaunchWiring({
    roster: makeRoster(OLD_LEAD), inbox: [], leadTerminal: makeTerminal(OLD_LEAD, "claude-a"), leadRole: LEAD_ROLE,
    aiProgram: CLAUDE_PROGRAM, machineId: "m1", accountBindings: [bind("claude-a"), bind("claude-b")], terminals: [],
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 10 }), herdrClient: h.core.client,
    herdrDispatch: {
      ...h.core.dispatch,
      killTerminal: (params) => (params.terminal.endsWith(OLD_LEAD) ? Promise.reject(new Error("permission denied")) : h.core.dispatch.killTerminal?.(params) ?? Promise.reject(new Error("no kill"))),
      runTerminal: h.runTerminal,
    },
    reason: "quota", nowMs: NOW,
  }));
  const stuck: unknown = expect.stringContaining("Failed to stop the previous lead terminal (call_failed)");
  expect(out).toMatchObject({ ok: false, code: "launch_failed", reason: stuck });
  expect(JSON.stringify(out)).not.toContain("permission denied");
  expect([...h.core.kills, ...h.core.removes]).toContain("t-new1");
  expect(WorkGroupRosterDocSchema.parse(h.core.readDoc(workGroupRosterDocName(GROUP)).value).leadTerminalId).toBe(OLD_LEAD);
});

it("checks alternate account before consuming throttle cooldown", async () => {
  const h = await setupHarness();
  const throttle = new QuotaRelaunchThrottle({ gapMinutes: 10 });
  const missing = await relaunchQuotaExhaustedLead(withLaunchWiring({
    roster: makeRoster(), inbox: [], leadTerminal: makeTerminal(OLD_LEAD, "claude-a"), leadRole: LEAD_ROLE,
    aiProgram: CLAUDE_PROGRAM, machineId: "m1", accountBindings: [bind("claude-a")], terminals: [],
    throttle, herdrClient: h.core.client, herdrDispatch: { ...h.core.dispatch, runTerminal: h.runTerminal }, reason: "quota", nowMs: NOW,
  }));
  expect(missing).toMatchObject({ ok: false, code: "no_alternate_account" });
  expect(throttle.lastRelaunchAt(GROUP)).toBeNull();
});

it("sends nothing to a replacement of a group that changed hands, and moves the roster only once the takeover is delivered", async () => {
  const conflictHarness = await setupHarness("t-other-lead");
  const conflictOut = await relaunchQuotaExhaustedLead(withLaunchWiring({
    roster: makeRoster(OLD_LEAD), inbox: [], leadTerminal: makeTerminal(OLD_LEAD, "claude-a"), leadRole: LEAD_ROLE,
    aiProgram: CLAUDE_PROGRAM, machineId: "m1", accountBindings: [bind("claude-a"), bind("claude-b")], terminals: [],
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 10 }), herdrClient: conflictHarness.core.client,
    herdrDispatch: { ...conflictHarness.core.dispatch, runTerminal: conflictHarness.runTerminal }, reason: "quota", nowMs: NOW,
  }));
  expect(conflictOut).toMatchObject({ ok: false, code: "launch_failed" });
  expect([...conflictHarness.core.kills, ...conflictHarness.core.removes]).toContain("t-new1");
  expect(conflictHarness.core.sendsTo("t-new1")).toEqual([]);
  expect(WorkGroupRosterDocSchema.parse(conflictHarness.core.readDoc(workGroupRosterDocName(GROUP)).value).leadTerminalId).toBe("t-other-lead");

  const sendFailHarness = await setupHarness(OLD_LEAD);
  const sendFailOut = await relaunchQuotaExhaustedLead(withLaunchWiring({
    roster: makeRoster(OLD_LEAD), inbox: [], leadTerminal: makeTerminal(OLD_LEAD, "claude-a"), leadRole: LEAD_ROLE,
    aiProgram: CLAUDE_PROGRAM, machineId: "m1", accountBindings: [bind("claude-a"), bind("claude-b")], terminals: [],
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 10 }), herdrClient: sendFailHarness.core.client,
    herdrDispatch: {
      ...sendFailHarness.core.dispatch,
      runTerminal: sendFailHarness.runTerminal,
      sendToTerminal: () => Promise.reject(new Error("send failed")),
    },
    reason: "quota", nowMs: NOW,
  }));
  const why: unknown = expect.stringContaining("Sending the first message failed");
  expect(sendFailOut).toMatchObject({ ok: false, code: "launch_failed", reason: why });
  expect(JSON.stringify(sendFailOut)).not.toContain("send failed");
  expect([...sendFailHarness.core.kills, ...sendFailHarness.core.removes]).toContain("t-new1");
  expect(WorkGroupRosterDocSchema.parse(sendFailHarness.core.readDoc(workGroupRosterDocName(GROUP)).value).leadTerminalId).toBe(OLD_LEAD);
  expect(buildLeadTakeoverPrompt({ roster: makeRoster(), inbox: [], newAccountAlias: "claude-b", reason: "quota" })).toContain("claude-b");
});

it("refuses to report ok when roster doc is missing (group disbanded) and cleans up launched terminal", async () => {
  const core = new FakeWorkGroupCore("/work/fake-repo");
  await core.addTerminal(OLD_LEAD, { group: GROUP, "orca.role": "lead", "orca.account": "claude-a" });
  const out = await relaunchQuotaExhaustedLead(withLaunchWiring({
    roster: makeRoster(OLD_LEAD), inbox: [], leadTerminal: makeTerminal(OLD_LEAD, "claude-a"), leadRole: LEAD_ROLE,
    aiProgram: CLAUDE_PROGRAM, machineId: "m1", accountBindings: [bind("claude-a"), bind("claude-b")], terminals: [],
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 10 }), herdrClient: core.client,
    herdrDispatch: {
      ...core.dispatch,
      runTerminal: async (params) => {
        await core.addTerminal("t-new1", params.labels ?? {});
        return makeTerminal("t-new1", "claude-b");
      },
    },
    reason: "quota", nowMs: NOW,
  }));
  expect(out).toMatchObject({ ok: false, code: "launch_failed" });
  expect([...core.kills, ...core.removes]).toContain("t-new1");
});
