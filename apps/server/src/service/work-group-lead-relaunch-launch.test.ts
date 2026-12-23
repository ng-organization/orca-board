// 负责人换号重起时的投放、发凭证和收拾：设置文件、章程、权限规则少一样都不起人；每一步失败都不留能用的凭证、目录和半截终端。
// 假 herdr-core + 内存里的真凭证服务。`leadLauncher` 是第一次起负责人那几步的替身：投放用真的 stageWorkGroupRoleAssets。
import { LOCAL_MACHINE_CODE, WorkGroupDocGroupIdSchema, WorkGroupRoleIdentitySchema, type RoleEntry } from "@orca-board/contract";
import { describe, expect, it, onTestFinished } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { AGY, CLAUDE, LIAISON } from "../testing/work-group-account-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { SpawnCore } from "../testing/work-group-spawn-core-test-fixture.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import {
  launchReplacementLead, resolveLeadRelaunchDeps, type LeadLaunchRequest, type LeadLauncher, type LeadRelaunchDeps, type LeadRelaunchWiring,
} from "./work-group-lead-relaunch-launch.ts";
import { stageWorkGroupRoleAssets } from "./work-group-staging.ts";

const SECRET_TEXT = "/home/someone/.secret refused for someone@example.com";
const CHARTER = "# Relaunch Charter\n- Keep the evidence.";
const LEAD: RoleEntry = { ...LIAISON, id: "lead", accountAlias: "new-account", charter: CHARTER };
const BACKEND_URL = ["http", "://", "127.0.0.1:1/api"].join("");
const OLD = "t1";
/** 两家程序各把章程写成什么文件。 */
const CHARTER_FILE: Readonly<Record<string, string>> = { claude_code: "role-charter.md", agy: "agent.md" };

const REQUEST: LeadLaunchRequest = {
  groupId: WorkGroupDocGroupIdSchema.parse("wg-1-abcdef"), projectId: "repo:0123456789abcdef", issueNumber: 1, role: LEAD, program: CLAUDE,
  wrapCommand: (command) => ["swap", "new-account", ...command], cwd: "/work/tree", prompt: "take over", labels: { "orca.role": "lead" },
};

function launcherOf(client: HerdrClientPort, dispatch: HerdrDispatchPort): LeadLauncher {
  return {
    buildIdentity: ({ groupId, projectId, issueNumber, role }) => WorkGroupRoleIdentitySchema.safeParse({
      kind: "role", role: role.id, machineCode: LOCAL_MACHINE_CODE, projectId, issueNumber, workGroupId: `${LOCAL_MACHINE_CODE}:${groupId}`,
    }).data ?? null,
    stage: ({ role, program, wrapCommand, cwd, prompt, issueNumber }, credential) => stageWorkGroupRoleAssets({
      herdrClient: client, herdrDispatch: dispatch, hcMachineName: LOCAL_MACHINE_CODE, isLocal: true, role, program, wrapCliCommand: wrapCommand,
      cwd, prompt, ticket: issueNumber, ...credential,
    }),
    run: ({ cwd, labels }, staged) => dispatch.runTerminal({
      argv: staged.command, cwd, labels, env: { PATH: `${staged.dirPath}:${staged.devicePath}`, ORCA_TOKEN_FILE: staged.credentialFilePath },
    }),
  };
}

interface Rig {
  readonly core: FakeWorkGroupCore;
  readonly spawn: SpawnCore;
  readonly deps: LeadRelaunchDeps;
  readonly launch: (request?: LeadLaunchRequest) => ReturnType<typeof launchReplacementLead>;
  /** 到现在为止投放过的凭证里，还能用的有几份。 */
  readonly usableTokens: () => number;
  readonly issued: () => readonly string[];
  readonly leftDirs: () => readonly string[];
}

interface Faults {
  readonly write?: string;
  readonly chmod?: string;
}

/** `faults`：投放目录里文件名带这个词的，写入或收紧权限被拒。 */
async function newRig(faults: Faults = {}): Promise<Rig> {
  const core = new FakeWorkGroupCore("/work/tree");
  await core.addTerminal(OLD);
  const spawn = new SpawnCore(core);
  const refused = (word: string | undefined, path: string) => word !== undefined && path.includes(word);
  const client: HerdrClientPort = {
    ...spawn.client,
    execOnMachine: (params) => (params.argv[0] === "chmod" && refused(faults.chmod, params.argv[2] ?? "")
      ? Promise.reject(new Error(SECRET_TEXT)) : spawn.client.execOnMachine(params)),
  };
  const dispatch: HerdrDispatchPort = {
    ...spawn.dispatch,
    writeFile: (params) => (refused(faults.write, params.path) || spawn.dispatch.writeFile === undefined
      ? Promise.reject(new Error(SECRET_TEXT)) : spawn.dispatch.writeFile(params)),
  };
  const logger = createNoopLogger();
  const board = createMemoryBoard(client, logger);
  onTestFinished(() => board.close());
  const deps: LeadRelaunchDeps = {
    launcher: launcherOf(client, dispatch), authService: board.authService, backendUrl: BACKEND_URL, logger, herdrClient: client, herdrDispatch: dispatch,
    cleanupTracker: new WorkGroupCleanupTracker({ herdrClient: client, authService: board.authService, logger }),
  };
  const issued = () => spawn.writes.filter((write) => write.path.endsWith("role-credential.json"))
    .flatMap((write) => /orca_[\w-]+/u.exec(write.data.toString("utf8")) ?? []);
  const stopOld = async (): Promise<null> => {
    await dispatch.killTerminal?.({ terminal: OLD });
    return null;
  };
  return {
    core, spawn, deps, issued,
    launch: (request = REQUEST) => launchReplacementLead(deps, request, stopOld),
    usableTokens: () => issued().filter((token) => board.authService.authenticateBearerHeader(`Bearer ${token}`) !== null).length,
    leftDirs: () => spawn.leftovers(LOCAL_MACHINE_CODE, "/tmp").filter((path) => path.includes("orca-role")),
  };
}

async function launched(rig: Rig) {
  const outcome = await rig.launch();
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome.lead;
}

async function expectNothingLeft(rig: Rig): Promise<void> {
  expect(rig.issued().length, "对照：这次投放过凭证").toBeGreaterThan(0);
  expect(rig.usableTokens()).toBe(0);
  expect(rig.leftDirs()).toEqual([]);
  expect(rig.deps.cleanupTracker.snapshotTrackedEntries().size).toBe(0);
  const live = (await rig.core.client.listTerminals(true)).terminals.filter((t) => t.state === "live" && t.address !== OLD);
  expect(live).toEqual([]);
}

it("新负责人有自己的凭证，身份是本组负责人；命令包着新账号，指向自己目录里的设置和章程", async () => {
  const rig = await newRig();
  const lead = await launched(rig);
  const [run] = rig.spawn.started();
  expect(run?.address).toBe(lead.address);
  expect(run?.params.argv.slice(0, 3)).toEqual(["swap", "new-account", "claude"]);
  const dir = run?.params.env?.["PATH"]?.split(":")[0] ?? "";
  expect(run?.params.argv).toContain(`${dir}/role-settings.json`);
  expect(rig.spawn.writes.some((write) => write.path.startsWith(`${dir}/`) && write.data.toString("utf8").includes("# Relaunch Charter"))).toBe(true);
  expect(rig.issued()).toHaveLength(1);
  expect(rig.deps.authService.authenticateBearerHeaderWithMeta(`Bearer ${rig.issued()[0] ?? ""}`))
    .toMatchObject({ identity: { kind: "role", role: "lead", workGroupId: "m1:wg-1-abcdef", issueNumber: 1 } });
  expect([...rig.deps.cleanupTracker.snapshotTrackedEntries()]).toMatchObject([{ groupId: "wg-1-abcdef", address: lead.address, dirPath: dir }]);
});

describe.each([CLAUDE, AGY])("$id：投放不成就不起人", (program) => {
  it.each<Faults & { readonly what: string }>([
    { what: "设置文件（含权限规则）写不进去", write: "role-settings.json" },
    { what: "设置文件写进去了，收紧权限失败", chmod: "role-settings.json" },
    { what: "章程写不进去", write: CHARTER_FILE[program.id] ?? "" },
  ])("$what：报重起失败，旧负责人还在，什么都不留", async (faults) => {
    const rig = await newRig(faults);
    const outcome = await rig.launch({ ...REQUEST, program });
    expect(outcome).toEqual({ ok: false, reason: "Failed to stage the settings and charter of the replacement lead (call_failed)" });
    expect(rig.spawn.runs).toEqual([]);
    expect(rig.core.kills).toEqual([]);
    await expectNothingLeft(rig);
  });
});

it("旧终端停不掉：不起新的，凭证和目录收干净", async () => {
  const rig = await newRig();
  const outcome = await launchReplacementLead(rig.deps, REQUEST, () => Promise.resolve("still running"));
  expect(outcome).toEqual({ ok: false, reason: "still running" });
  expect(rig.spawn.runs).toEqual([]);
  await expectNothingLeft(rig);
});

it("新终端起不来：只报哪一步和原因码，凭证和目录收干净", async () => {
  const rig = await newRig();
  rig.spawn.failRuns = true;
  expect(await rig.launch()).toEqual({ ok: false, reason: "Failed to start the replacement lead terminal (spawn_failed)" });
  await expectNothingLeft(rig);
});

it("凭证登记不上：新终端停掉，目录收干净", async () => {
  const rig = await newRig();
  const authService = Object.assign(Object.create(rig.deps.authService) as typeof rig.deps.authService, {
    registerPreparedCredential: () => { throw new Error(SECRET_TEXT); },
  });
  const outcome = await launchReplacementLead({ ...rig.deps, authService }, REQUEST, () => Promise.resolve(null));
  expect(outcome).toEqual({ ok: false, reason: "Failed to register the credential of the replacement lead (call_failed)" });
  await expectNothingLeft(rig);
});

it("起来以后再收回：终端停掉，凭证作废，目录删掉", async () => {
  const rig = await newRig();
  const lead = await launched(rig);
  expect(rig.usableTokens(), "对照：收回之前凭证能用").toBe(1);
  expect(await lead.rollback()).toBeNull();
  await expectNothingLeft(rig);
});

it("收回时终端停不掉：如实报出来，凭证照样作废", async () => {
  const rig = await newRig();
  const stuck: HerdrDispatchPort = { ...rig.deps.herdrDispatch, killTerminal: () => Promise.reject(new Error(SECRET_TEXT)) };
  const outcome = await launchReplacementLead({ ...rig.deps, herdrDispatch: stuck }, REQUEST, () => Promise.resolve(null));
  expect(outcome.ok && await outcome.lead.rollback()).toBe("cleanup failed: call_failed");
  expect(rig.usableTokens()).toBe(0);
  expect(rig.leftDirs()).toEqual([]);
});

it("算不出本组身份：不投放、不停旧的", async () => {
  const rig = await newRig();
  expect(await rig.launch({ ...REQUEST, projectId: "not a project" })).toMatchObject({ ok: false });
  expect([rig.issued(), rig.core.kills, rig.spawn.runs]).toEqual([[], [], []]);
});

it.each<keyof LeadRelaunchWiring>(["leadLauncher", "authService", "cleanupTracker", "getApiBaseUrl", "logger"])("后台没给 %s：拒绝重起", async (missing) => {
  const { deps } = await newRig();
  const { launcher: leadLauncher, authService, cleanupTracker, logger, ...herdr } = deps;
  const wiring: LeadRelaunchWiring = { leadLauncher, authService, cleanupTracker, logger, getApiBaseUrl: () => BACKEND_URL };
  expect(resolveLeadRelaunchDeps(wiring, herdr)).toMatchObject({ ok: true });
  expect(resolveLeadRelaunchDeps({ ...wiring, [missing]: undefined }, herdr)).toMatchObject({ ok: false });
  expect(resolveLeadRelaunchDeps({ ...wiring, getApiBaseUrl: () => "" }, herdr)).toMatchObject({ ok: false });
});
