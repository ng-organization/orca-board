// 起人失败以后撤干净的单测（不起后台；整条路的验收在 testing/work-groups-spawn-delivery.test.ts）：
// 这次新建的分支也要撤，不然照报错提示重试会撞上「分支已存在」；撤不掉的要说出来，名册里的记录留给后面的清扫。
import {
  AgentIdSchema, ORCA_SLOTS_DOC_NAME, OrcaSlotsDocSchema, WorkGroupRoleIdentitySchema, WorkGroupRosterDocSchema, workGroupRosterDocName,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createAuthService } from "./auth-service.ts";
import { createAccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { emptyRollbackState, rollbackFailedSpawn } from "./work-group-spawn-rollback.ts";

const NEW_BRANCH = {
  originUrl: "https://example.com/org/repo.git", repoPath: "/srv/repo",
  worktreePath: "/srv/trees/wk", branch: "feat/wk", baseRef: "origin/main",
};
const REMOTE_BRANCH = {
  originUrl: NEW_BRANCH.originUrl, repoPath: NEW_BRANCH.repoPath,
  worktreePath: NEW_BRANCH.worktreePath, branch: NEW_BRANCH.branch,
};

const BEFORE = WorkGroupRosterDocSchema.parse({
  groupId: "wg-1254-abc123", projectId: `local:m1:${"a".repeat(16)}`, issueNumber: 1254, leadTerminalId: "m1:t1",
  configVersion: "a".repeat(64), createdAt: "2026-12-22T00:00:00.000Z",
  members: [{ terminalId: "m1:t2", address: "t2", role: "reviewer", deliveredReportSeq: 0 }],
});

const PENDING = "m1:t_pending_x";
const SCOPE = "resource:m1:gemini_app";

interface Setup {
  /** argv 里同时含每一项的命令回失败。 */
  readonly failing?: readonly string[];
  /** 终端停不掉。 */
  readonly stuck?: boolean;
  /** 名额此刻挂在谁名下；换名之前就失败的还在临时占位名下，也还没写名册。 */
  readonly slotHolder?: string;
  /** 名额文档再也写不进去。 */
  readonly slotsBroken?: boolean;
}

const STAGED = {
  dirPath: "/tmp/orca-role.x", credentialFilePath: "/tmp/orca-role.x/token.json", orcaScriptPath: "/tmp/orca-role.x/orca",
  settingsFilePath: "/tmp/orca-role.x/settings.json", devicePath: "/usr/bin", command: ["agy"], providerEnv: {},
};
const AGENT_ID = AgentIdSchema.parse("m1:t9");
const IDENTITY = WorkGroupRoleIdentitySchema.parse({
  kind: "role", role: "worker", machineCode: "m1", projectId: BEFORE.projectId,
  workGroupId: `m1:${BEFORE.groupId}`, issueNumber: 1254, roleInstanceId: "rol:0123456789ab",
});
const REMOVE_ROLE_DIR = `rm -rf -- ${STAGED.dirPath}`;

/** 起到一半（已建工作目录、已占名额和账号）时撤掉。 */
async function rollback(worktree: typeof REMOTE_BRANCH & { readonly baseRef?: string }, setup: Setup = {}) {
  const { failing = [], stuck = false, slotHolder = "m1:t9" } = setup;
  const core = new FakeWorkGroupCore("/srv");
  const argvs: string[] = [];
  const herdrClient = {
    ...core.client,
    execOnMachine: (params: RemoteExecParams) => {
      // 跟真 herdr-core 一样：主控机不是一台「远端设备」，没标 onLocalCore 就找不到它。
      if (params.machineName === "m1" && params.onLocalCore !== true) return Promise.reject(new Error("unknown machine m1"));
      argvs.push(params.argv.join(" "));
      const fails = failing.length > 0 && failing.every((part) => params.argv.includes(part));
      return Promise.resolve(fakeHcExecResult(fails ? { code: 1, stderr: "refused\n" } : {}));
    },
  };
  await core.addTerminal("t9");
  const docName = workGroupRosterDocName(BEFORE.groupId);
  core.writeDocDirect(docName, {
    ...BEFORE,
    members: [...BEFORE.members, { terminalId: "m1:t9", address: "t9", role: "worker", deliveredReportSeq: 0 }],
    worktrees: [{ machineCode: "m1", branch: worktree.branch, repoPath: worktree.repoPath, worktreePath: worktree.worktreePath, issueNumber: 1254 }],
  });
  core.writeDocDirect(ORCA_SLOTS_DOC_NAME, { scopes: [{ scope: SCOPE, limit: 2, holders: [{ holder: "m1:t2" }, { holder: slotHolder }], queue: [] }] });
  if (setup.slotsBroken === true) core.conflictForever(ORCA_SLOTS_DOC_NAME);
  const logger = createNoopLogger();
  const accountRuntime = createAccountSelectionRuntime({ logger, now: () => 0 });
  accountRuntime.registry.reserve("account", "m1").bind("t9");
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const token = authService.generateSecretToken();
  authService.registerPreparedCredential({ token, identity: IDENTITY, origin: "restricted_role", boundAgentId: AGENT_ID, isWorkerRole: true });
  const herdrDispatch = stuck
    ? { ...core.dispatch, killTerminal: () => Promise.reject(new Error("link down")) }
    : core.dispatch;
  const leftovers = await rollbackFailedSpawn({
    deps: { herdrClient, herdrDispatch, logger, authService, accountRuntime, cleanupTracker: new WorkGroupCleanupTracker({ herdrClient, logger }) },
    validated: { target: { isLocal: true, machineCode: "m1", hcMachineName: "m1", hcMachineId: null } },
    rosterBefore: BEFORE,
    worktree,
    state: {
      ...emptyRollbackState(true), staged: STAGED, terminalAddress: "t9", terminalId: "m1:t9", agentId: AGENT_ID,
      credentialRegistered: true, accountBound: true, rosterTouched: slotHolder !== PENDING,
    },
    slotSpecs: [{ scope: SCOPE }],
    pendingHolder: PENDING,
    machineCtx: { byCode: new Map(), byName: new Map() },
  });
  return {
    leftovers, argvs,
    roster: WorkGroupRosterDocSchema.parse(core.readDoc(docName).value),
    holders: OrcaSlotsDocSchema.parse(core.readDoc(ORCA_SLOTS_DOC_NAME).value).scopes.flatMap((scope) => scope.holders.map((item) => item.holder)),
    accounts: accountRuntime.registry.size(),
    credential: authService.authenticateBearerHeader(`Bearer ${token}`),
  };
}

const REMOVE_TREE = "git -C /srv/repo worktree remove --force -- /srv/trees/wk";
const DELETE_BRANCH = "git -C /srv/repo branch -D -- feat/wk";

it("新建的工作目录和分支一起撤掉，名册回到起之前", async () => {
  const { leftovers, argvs, roster, holders, accounts } = await rollback(NEW_BRANCH);
  expect(leftovers).toBe("");
  expect(argvs.filter((argv) => argv === REMOVE_TREE || argv === DELETE_BRANCH)).toEqual([REMOVE_TREE, DELETE_BRANCH]);
  expect(roster).toEqual(BEFORE);
  expect(holders, "只放自己的名额").toEqual(["m1:t2"]);
  expect(accounts).toBe(0);
});

it("换名之前就失败、终端停掉了：临时占位的名额照样放掉", async () => {
  const { leftovers, holders, accounts } = await rollback(NEW_BRANCH, { slotHolder: PENDING });
  expect({ leftovers, holders, accounts }).toEqual({ leftovers: "", holders: ["m1:t2"], accounts: 0 });
});

it("从远端检出的分支不删", async () => {
  const { leftovers, argvs } = await rollback(REMOTE_BRANCH);
  expect(leftovers).toBe("");
  expect(argvs).toContain(REMOVE_TREE);
  expect(argvs).not.toContain(DELETE_BRANCH);
});

it("新分支上已经有自己的提交就留着，并报出来", async () => {
  const { leftovers, argvs, roster } = await rollback(NEW_BRANCH, { failing: ["merge-base"] });
  expect(leftovers).toContain("(branch feat/wk)");
  expect(argvs).not.toContain(DELETE_BRANCH);
  expect(roster).toEqual(BEFORE);
});

it("工作目录删不掉：报出来，名册里留着它的登记，人照样撤掉", async () => {
  const { leftovers, argvs, roster } = await rollback(NEW_BRANCH, { failing: ["worktree", "remove"] });
  expect(leftovers).toContain("(worktree /srv/trees/wk; branch feat/wk)");
  expect(argvs).not.toContain(DELETE_BRANCH);
  expect(roster.members).toEqual(BEFORE.members);
  expect(roster.worktrees).toMatchObject([{ worktreePath: "/srv/trees/wk" }]);
});

it("终端没停掉：名额、账号占用、工作目录、分支和名册登记都留着，凭证和角色目录照撤，报错逐样列出", async () => {
  const { leftovers, argvs, roster, holders, accounts, credential } = await rollback(NEW_BRANCH, { stuck: true });
  expect(credential, "凭证已吊销").toBeNull();
  expect(argvs, "只撤角色目录").toEqual([REMOVE_ROLE_DIR]);
  expect(roster.members.map((member) => member.address)).toEqual(["t2", "t9"]);
  expect(roster.worktrees).toMatchObject([{ worktreePath: "/srv/trees/wk" }]);
  expect(holders).toEqual(["m1:t2", "m1:t9"]);
  expect(accounts).toBe(1);
  expect(leftovers).toMatch(/terminal t9 could not be stopped.*Stop terminal t9 .*first/su);
  for (const kept of ["account reservation", `concurrency slots ${SCOPE}`, "worktree /srv/trees/wk", "branch feat/wk", "roster entry"]) {
    expect(leftovers).toContain(kept);
  }
});

it("换名之前就失败、终端又没停掉：名额换到终端名下再留，不然临时占位会被清掉", async () => {
  const { leftovers, holders } = await rollback(NEW_BRANCH, { stuck: true, slotHolder: PENDING });
  expect(holders).toEqual(["m1:t2", "m1:t9"]);
  expect(leftovers).toContain(`concurrency slots ${SCOPE}`);
  expect(leftovers, "还没写过名册，不说留着登记").not.toContain("roster entry");
});

it("名额换不到终端名下：报错写明它会自己被放掉", async () => {
  const { leftovers } = await rollback(NEW_BRANCH, { stuck: true, slotHolder: PENDING, slotsBroken: true });
  expect(leftovers).toMatch(/concurrency slots resource:m1:gemini_app could not be moved to that terminal/u);
});
