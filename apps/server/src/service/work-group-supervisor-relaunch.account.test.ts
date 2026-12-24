// 负责人额度用完换号重起时挑哪个号：跟起角色共用同一套排序和跳过规则，对接的号不进候选。
import { AgentIdSchema, WorkGroupRosterDocSchema, workGroupRosterDocName, type QuotaAccount, type RoleEntry, type WorkGroupRosterDoc } from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal, HerdrRunParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { CLAUDE, LIAISON, NOW, account, accountRuntime, bound, liveTerminal, quota, quotaServiceOf } from "../testing/work-group-account-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import type { LeadLauncher } from "./work-group-lead-launch.ts";
import type { LeadRelaunchWiring } from "./work-group-lead-relaunch-launch.ts";
import {
  QuotaRelaunchThrottle, relaunchQuotaExhaustedLead, resolveLaunchArgv, resolveRelaunchPool, selectReplacementAccount,
} from "./work-group-supervisor-relaunch.ts";

const ROSTER: WorkGroupRosterDoc = {
  groupId: "wg-1-abcdef", projectId: "repo:0123456789abcdef", issueNumber: 1, issueQueue: [], completedIssues: [], leadTerminalId: "t-lead",
  configVersion: "a".repeat(64), createdAt: "2026-12-21T08:00:00.000Z", members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
};
const claude = (alias: string, ref: string) => bound(alias, ref, "cswap");
const leadWith = (...aliases: string[]): RoleEntry => ({ ...LIAISON, id: "lead", accountAlias: aliases });

/** 负责人现在用着 claude-cur；没写 `allRoles` 就是没有对接角色。 */
function relaunchInput(leadRole: RoleEntry, core = new FakeWorkGroupCore("/work")) {
  return {
    roster: ROSTER, inbox: [], leadTerminal: liveTerminal("t-lead", { "orca.role": "lead", "orca.account": "claude-cur" }), leadRole, aiProgram: CLAUDE,
    machineId: "m1", localCoreId: null, terminals: [], nowMs: NOW, reason: "quota exhausted",
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 1 }), herdrClient: core.client, herdrDispatch: core.dispatch,
  };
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

/** 真走一遍换号重起：停旧终端、用新号起新终端。返回结果和起终端的参数。 */
async function relaunch(aliases: readonly string[], accounts: readonly QuotaAccount[]) {
  const core = new FakeWorkGroupCore("/work");
  core.writeDocDirect(workGroupRosterDocName(ROSTER.groupId), ROSTER);
  await core.addTerminal("t-lead");
  const runs: HerdrRunParams[] = [];
  const input = relaunchInput(leadWith(...aliases), core);
  const outcome = await relaunchQuotaExhaustedLead(withLaunchWiring({
    ...input, accountBindings: aliases.map((alias, i) => claude(alias, String(i + 1))), quotaOutput: quota({ claude_code: accounts }),
    herdrDispatch: { ...core.dispatch, runTerminal: async (params) => {
      runs.push(params);
      await core.addTerminal("t-new", params.labels);
      return liveTerminal("t-new", params.labels);
    } },
  }));
  return { outcome, runs };
}

it("挑额度快重置、该赶紧用掉的号，不挑已用最少的；新终端的标签写新号", async () => {
  const { outcome, runs } = await relaunch(["claude-cur", "claude-low-used", "claude-fast-reset"], [
    account("1", [80, 30], { fiveHour: [100, 2] }), account("2", [20, 150], { fiveHour: [10, 2] }), account("3", [60, 10], { fiveHour: [10, 2] }),
  ]);
  expect(outcome).toMatchObject({ ok: true, newAccountAlias: "claude-fast-reset" });
  expect(runs.map((run) => run.labels?.["orca.account"])).toEqual(["claude-fast-reset"]);
});

it("五小时额度过了 90% 的号跳过，哪怕它排在前面", async () => {
  const { outcome } = await relaunch(["claude-cur", "claude-5h-high", "claude-healthy"], [
    account("1", [70, 30], { fiveHour: [100, 2] }), account("2", [10, 8], { fiveHour: [92, 2] }), account("3", [95, 80], { fiveHour: [30, 2] }),
  ]);
  expect(outcome).toMatchObject({ ok: true, newAccountAlias: "claude-healthy" });
});

const NO_ALIAS_LIAISON: RoleEntry = { ...LIAISON, accountAlias: undefined };
const THREE_BINDINGS = [claude("claude-a", "1"), claude("claude-b", "2"), claude("claude-default", "3")];

it("候选里没有对接配的号；写成 m1 的绑定按本机编号也认得，命令照样包上账号", () => {
  const leadRole = leadWith("claude-a");
  const input = {
    ...relaunchInput(leadRole), machineId: "core-1", localCoreId: "core-1", allRoles: [{ ...LIAISON, accountAlias: "claude-liaison" }, leadRole],
    accountBindings: [claude("claude-a", "1"), { ...claude("claude-b", "2"), machineId: "core-1" }, claude("claude-liaison", "3")],
  };
  expect(resolveRelaunchPool(input)).toEqual(["claude-a", "claude-b"]);
  expect(resolveLaunchArgv(input, "claude-a", ["claude"]).slice(0, 3)).toEqual(["cswap", "run", "1"]);
});

it("对接没配号时，候选里没有本机的默认登录号", () => {
  const leadRole = leadWith("claude-a");
  const quotaOutput = quota({ claude_code: [account("1", [10, 2]), account("2", [10, 2]), account("3", [10, 2], { active: true })] });
  expect(resolveRelaunchPool({ ...relaunchInput(leadRole), accountBindings: THREE_BINDINGS, allRoles: [NO_ALIAS_LIAISON, leadRole], quotaOutput }))
    .toEqual(["claude-a", "claude-b"]);
});

it("没预先给额度就现读，读到的默认登录号同样不挑", async () => {
  const leadRole = leadWith("claude-a", "claude-b");
  const output = quota({ claude_code: [account("1", [90, 50]), account("2", [80, 50]), account("3", [0, 50], { active: true })] });
  const picked = await selectReplacementAccount({
    ...relaunchInput(leadRole), leadTerminal: liveTerminal("t-lead", { "orca.account": "claude-a" }), accountBindings: THREE_BINDINGS,
    allRoles: [NO_ALIAS_LIAISON, leadRole], accountRuntime: accountRuntime({ quotaService: quotaServiceOf(output) }),
  });
  expect(picked).toMatchObject({ ok: true, accountAlias: "claude-b" });
});

/** 换号重起一次，新终端起来后报的状态是 `status`。 */
async function relaunchSeeing(status: HerdrTerminal["status"]) {
  const core = new FakeWorkGroupCore("/work");
  core.writeDocDirect(workGroupRosterDocName(ROSTER.groupId), ROSTER);
  await core.addTerminal("t-lead");
  const herdrClient: HerdrClientPort = {
    ...core.client,
    readTerminalScreen: () => Promise.resolve({ text: "", complete: true, how: "fake-tail", why: null }),
    listTerminals: async (all) => {
      const listed = await core.client.listTerminals(all);
      return { ...listed, terminals: listed.terminals.map((t) => (t.address === "t-new" ? { ...t, status } : t)) };
    },
  };
  const outcome = await relaunchQuotaExhaustedLead(withLaunchWiring({
    ...relaunchInput(leadWith("claude-cur", "claude-next"), core), herdrClient,
    accountBindings: [claude("claude-cur", "1"), claude("claude-next", "2")], quotaOutput: quota({ claude_code: [account("1", [100, 2]), account("2", [10, 2])] }),
    herdrDispatch: { ...core.dispatch, runTerminal: async (params) => {
      await core.addTerminal("t-new", params.labels);
      return liveTerminal("t-new", params.labels);
    } },
  }));
  const rosterLead = WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(ROSTER.groupId)).value).leadTerminalId;
  return { outcome, core, rosterLead };
}

it("接手说明跟第一次起的第一句话走同一套：能收字了发给新负责人，只发一遍", async () => {
  const { outcome, core } = await relaunchSeeing({ state: "idle", app: "claude-code" });
  expect(outcome).toMatchObject({ ok: true });
  expect(core.sendsTo("t-new").map((send) => send.text.split("\n")[0])).toEqual(["# Lead Takeover Context"]);
});

it("新负责人停在登录框：接手说明不发，终端停掉，花名册指回旧负责人，原因照第一次起的说法", async () => {
  const { outcome, core, rosterLead } = await relaunchSeeing({ state: "blocked", app: "claude-code", kind: "auth", msg: "log in" });
  const why: unknown = expect.stringContaining("stopped at a login dialog");
  expect(outcome).toMatchObject({ ok: false, code: "launch_failed", reason: why });
  expect(core.sendsTo("t-new")).toEqual([]);
  expect([...core.kills, ...core.removes]).toContain("t-new");
  expect(rosterLead).toBe("t-lead");
});
