// 换了编排配置不用重启后台：同一个工作组服务实例，中途换「当前配置」，看换前换后起出来的终端、花名册和返回值。
// 对应工单标准 1–5、10。接口约定见 ../testing/live-orchestration-config-test-fixture.ts 开头。
import {
  RoleIdSchema, StartSideTaskInputSchema, TerminalIdSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type Identity, type WorkGroupDocGroupId,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { loadServerConfig } from "../adapters/config.ts";
import { createCoreBoardAndWorkGroups } from "../server-bootstrap.ts";
import {
  LIVE_API_BASE, LIVE_PROJECT, NEW_LAUNCH, OLD_LAUNCH, OTHER_PROJECT_RESOLVER, OWNER, createLiveWorkGroupService, holdableClient,
  loadLiveConfig, makeLiveTempDir, onLiveConfigCleanup, runLiveConfigCleanups, setupLiveWorkGroups, startLiveBoard, type LaunchView,
} from "../testing/live-orchestration-config-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { WiringCore } from "../testing/work-groups-910-core-test-fixture.ts";
import { SupervisorCore, createFakeClock } from "../testing/work-groups-supervisor-core-test-fixture.ts";

const ISSUE = 1272;
const WORKER = RoleIdSchema.parse("worker");
const LEAD_TERMINAL = TerminalIdSchema.parse("m1:t1");
const SIDE_INPUT = StartSideTaskInputSchema.parse({ role: "researcher", purpose: "live config", prompt: "Look something up." });

afterEach(runLiveConfigCleanups);

type LiveEnv = Awaited<ReturnType<typeof setupLiveWorkGroups>>;

function readRoster(core: FakeWorkGroupCore, groupId: WorkGroupDocGroupId) {
  return WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(groupId)).value);
}

async function startGroup(env: LiveEnv, leadTerminalId?: typeof LEAD_TERMINAL) {
  const res = await env.service.startWorkGroup(OWNER, {
    projectId: LIVE_PROJECT, issueNumber: ISSUE, ...(leadTerminalId !== undefined ? { leadTerminalId } : {}),
  });
  if (!res.ok) throw new Error(`startWorkGroup failed: ${JSON.stringify(res)}`);
  return { output: res.output, roster: readRoster(env.core, res.output.groupId) };
}

function tablesOf(config: Awaited<ReturnType<typeof loadLiveConfig>>["initial"]) {
  return { roles: config.roles, aiPrograms: config.aiPrograms, workflow: config.workflow };
}

describe("开工作组", () => {
  it("标准 1：换配置以后新开的组锁住新的三张表和版本号，负责人用新模型、新账号", async () => {
    const live = await loadLiveConfig();
    const env = await setupLiveWorkGroups(live);
    const before = await startGroup(env);
    live.current = live.next;
    const after = await startGroup(env);

    expect([before.output.configVersion, before.roster.configVersion]).toEqual([live.initial.version, live.initial.version]);
    expect([after.output.configVersion, after.roster.configVersion]).toEqual([live.next.version, live.next.version]);
    expect(after.roster.pinnedTables).toEqual(tablesOf(live.next));
    expect(env.launches("lead")).toEqual([OLD_LAUNCH, NEW_LAUNCH]);
  });

  it("标准 1：换配置以后用现成终端当负责人登记的组，锁住的也是新的，组里起的工人用新配置", async () => {
    const live = await loadLiveConfig();
    const env = await setupLiveWorkGroups(live);
    live.current = live.next;
    const { roster } = await startGroup(env, LEAD_TERMINAL);
    expect(roster.configVersion).toBe(live.next.version);
    expect(roster.pinnedTables).toEqual(tablesOf(live.next));

    const spawned = await env.service.spawnWorkGroup(OWNER, { groupId: roster.groupId, role: WORKER });
    expect(spawned.ok, JSON.stringify(spawned)).toBe(true);
    expect(env.launches("worker")).toEqual([NEW_LAUNCH]);
  });

  it("标准 1：后台组装时传进来的当前配置真的接到工作组服务上", async () => {
    const live = await loadLiveConfig();
    const core = new FakeWorkGroupCore("/tmp/orca-live-config-work");
    await core.addTerminal(LEAD_TERMINAL);
    const wiring = new WiringCore(core);
    const root = makeLiveTempDir();
    const { store, authService, logger } = await startLiveBoard(core, wiring.client);
    const { workGroupService } = createCoreBoardAndWorkGroups({
      config: loadServerConfig({ homeDir: root, env: { HOME: root } }),
      orchestration: live.initial, getOrchestration: () => live.current,
      herdrClient: wiring.client, herdrDispatch: wiring.dispatch, projectResolver: OTHER_PROJECT_RESOLVER, store, authService,
      getApiBaseUrl: () => LIVE_API_BASE, getRemoteApiBaseUrl: () => null, allowInsecureRemoteSpawnUrl: true,
      logger, homeOpt: { homeDir: root }, nowOpt: {},
    });
    onLiveConfigCleanup(() => { workGroupService.close(); });
    live.current = live.next;
    const res = await workGroupService.startWorkGroup(OWNER, { projectId: LIVE_PROJECT, issueNumber: ISSUE, leadTerminalId: LEAD_TERMINAL });
    expect(res).toMatchObject({ ok: true, output: { configVersion: live.next.version } });
  });

  it("标准 10（现在就该过的守卫）：没换过配置时，连开两组都用启动时那份", async () => {
    const live = await loadLiveConfig();
    const env = await setupLiveWorkGroups(live);
    const groups = [await startGroup(env), await startGroup(env)];
    expect(groups.map((g) => g.roster.configVersion)).toEqual([live.initial.version, live.initial.version]);
    expect(groups.map((g) => g.roster.pinnedTables)).toEqual([tablesOf(live.initial), tablesOf(live.initial)]);
    expect(env.launches("lead")).toEqual([OLD_LAUNCH, OLD_LAUNCH]);
  });
});

it("标准 2：换之前开工的组再起工人，仍用锁住的角色表，账号对应关系用当前的；在跑的终端不被关也不重起", async () => {
  const live = await loadLiveConfig();
  const env = await setupLiveWorkGroups(live);
  const { roster } = await startGroup(env);
  live.current = live.next;
  const spawned = await env.service.spawnWorkGroup(OWNER, { groupId: roster.groupId, role: WORKER });
  expect(spawned.ok, JSON.stringify(spawned)).toBe(true);

  expect(env.launches("worker")).toEqual([{ ...OLD_LAUNCH, accountCommand: "agy-swap run 9" }]);
  expect(env.launches("lead")).toEqual([OLD_LAUNCH]);
  expect({ kills: env.core.kills, removes: env.core.removes }).toEqual({ kills: [], removes: [] });
  const after = readRoster(env.core, roster.groupId);
  expect(after).toMatchObject({ configVersion: live.initial.version, leadTerminalId: roster.leadTerminalId });
  expect(after.pinnedTables).toEqual(tablesOf(live.initial));
});

/** 三种不看组里锁定内容的起法：起完返回是否成功，角色名用来找它的终端。 */
const FRESH_LAUNCHES = [
  { name: "旁活", role: "researcher", run: (env: LiveEnv) => env.service.startSideTask(OWNER, SIDE_INPUT) },
  { name: "调度", role: "dispatcher", run: (env: LiveEnv) => env.service.dispatchWorkGroups(OWNER, { projectId: LIVE_PROJECT, event: "Issue approved." }) },
  { name: "负责人", role: "lead", run: (env: LiveEnv) => env.service.startWorkGroup(OWNER, { projectId: LIVE_PROJECT, issueNumber: ISSUE }) },
] as const;

describe("旁活和调度", () => {
  it.each(FRESH_LAUNCHES.filter((c) => c.role !== "lead"))("标准 3：换完以后下一次起「$name」就用新配置", async ({ role, run }) => {
    const live = await loadLiveConfig();
    const env = await setupLiveWorkGroups(live);
    const before = await run(env);
    live.current = live.next;
    const after = await run(env);
    expect([before.ok, after.ok], JSON.stringify([before, after])).toEqual([true, true]);
    expect(env.launches(role)).toEqual([OLD_LAUNCH, NEW_LAUNCH]);
  });
});

describe("起角色途中换配置", () => {
  it.each(FRESH_LAUNCHES)("标准 4：起「$name」途中换了，这一个的模型、AI 程序、账号仍全部来自旧的那份，下一个才用新的", async ({ role, run }) => {
    const live = await loadLiveConfig();
    const env = await setupLiveWorkGroups(live);
    const held = env.holdNext();
    const pending = run(env);
    await held.entered;
    live.current = live.next;
    held.release();
    const first = await pending;
    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect(env.launches(role)).toEqual([OLD_LAUNCH]);

    const second = await run(env);
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(env.launches(role)).toEqual([OLD_LAUNCH, NEW_LAUNCH]);
  });

  it("标准 4：开组途中换了，花名册锁住的表和版本号跟起出来的负责人是同一份", async () => {
    const live = await loadLiveConfig();
    const env = await setupLiveWorkGroups(live);
    const held = env.holdNext();
    const pending = startGroup(env);
    await held.entered;
    live.current = live.next;
    held.release();
    const { roster } = await pending;
    expect(roster.configVersion).toBe(live.initial.version);
    expect(roster.pinnedTables).toEqual(tablesOf(live.initial));
    expect(env.launches("lead")).toEqual([OLD_LAUNCH]);
  });

  it("标准 4：起工人途中换了，这个工人的账号对应关系还是旧的，下一个工人才用新的", async () => {
    const live = await loadLiveConfig();
    const env = await setupLiveWorkGroups(live);
    const { roster } = await startGroup(env);
    const held = env.holdNext();
    const pending = env.service.spawnWorkGroup(OWNER, { groupId: roster.groupId, role: WORKER });
    await held.entered;
    live.current = live.next;
    held.release();
    const first = await pending;
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const second = await env.service.spawnWorkGroup(OWNER, { groupId: roster.groupId, role: WORKER });
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(env.launches("worker")).toEqual([OLD_LAUNCH, { ...OLD_LAUNCH, accountCommand: "agy-swap run 9" }] satisfies LaunchView[]);
  });
});

it("标准 1：谁能开组、查设备、等全部组、强制放名额、改没锁表的组的排队，也按换完以后的角色表判断", async () => {
  const live = await loadLiveConfig();
  const env = await setupLiveWorkGroups(live);
  const { roster } = await startGroup(env, LEAD_TERMINAL);
  env.core.writeDocDirect(workGroupRosterDocName(roster.groupId), { ...roster, pinnedTables: undefined });
  const slot = { scope: "demo-slot", holder: LEAD_TERMINAL };
  expect((await env.service.acquireSlot(OWNER, slot)).ok).toBe(true);
  const captain: Identity = {
    kind: "role", role: "captain", machineCode: "m1", projectId: LIVE_PROJECT, workGroupId: `m1:${roster.groupId}`, issueNumber: ISSUE,
  };
  const allowed = async (): Promise<readonly boolean[]> => {
    const results = [
      await env.service.startWorkGroup(captain, { projectId: LIVE_PROJECT, issueNumber: ISSUE, leadTerminalId: LEAD_TERMINAL }),
      await env.service.checkDevice(captain, { machine: "box2" }),
      await env.service.waitAllWorkGroups(captain, { timeoutSeconds: 1, includeMainAhead: false }, AbortSignal.abort()),
      await env.service.releaseSlot(captain, { ...slot, force: true }),
      await env.service.setWorkGroupQueue(captain, { groupId: roster.groupId, issues: [ISSUE] }),
    ];
    return results.map((res) => res.ok || res.code !== "FORBIDDEN");
  };
  expect(await allowed()).toEqual([false, false, false, false, false]);
  live.current = live.next;
  expect(await allowed()).toEqual([true, true, true, true, true]);
});

const PATROL_GROUP = "wg-1272-patrol";
const customBinding = (alias: string): string =>
  `[[account_bindings]]\nmachine_id = "m1"\naccount_alias = "${alias}"\nadapter = "custom"\ncommand = "acct-run"\nextra_args = ["--account", "${alias}"]`;
const patrolProgram = (id: string): string =>
  `[ai_programs.${id}]\nmode = "cli"\nadapter = "custom"\ncommand = ["${id}-cmd"]\nstatus_reporting = "unknown"\nmodel_vendor_rules = { gemini = "google" }\n[roles.lead]\nai_program = "${id}"`;

/** 一个没锁表的组，负责人的号额度用完了；两份配置里能换去的号和 AI 程序都不一样。 */
async function setupPatrol() {
  const live = await loadLiveConfig(
    [patrolProgram("old_ai"), customBinding("acct-old-spare")].join("\n"),
    [patrolProgram("new_ai"), customBinding("acct-new-spare")].join("\n"),
  );
  const base = new FakeWorkGroupCore("/tmp/orca-live-config-patrol");
  const clock = createFakeClock();
  const core = new SupervisorCore(base, clock);
  await base.addTerminal("t1", { "orca.role": "lead", "orca.name": "lead-1272", "orca.account": "acct-used" });
  base.writeDocDirect("owg-index", { groups: [PATROL_GROUP] });
  base.writeDocDirect(workGroupInboxDocName(PATROL_GROUP), { groupId: PATROL_GROUP, entries: [] });
  base.writeDocDirect(workGroupRosterDocName(PATROL_GROUP), WorkGroupRosterDocSchema.parse({
    groupId: PATROL_GROUP, projectId: LIVE_PROJECT, issueNumber: ISSUE, issueQueue: [ISSUE], completedIssues: [], leadTerminalId: "m1:t1",
    configVersion: live.initial.version, createdAt: clock.now().toISOString(), members: [], worktrees: [],
    scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
  }));
  const held = holdableClient(core.client);
  const service = await createLiveWorkGroupService(base, { client: held.client, dispatch: core.dispatch }, live, clock.now);
  const exhaust = async (address: string): Promise<void> => {
    core.setScreen(address, "Wait until quota resets (in 2h).");
    await core.setStatus(address, "blocked");
  };
  return {
    live, core, clock, exhaust, holdNext: held.holdNext,
    patrol: () => service.waitAllWorkGroups(OWNER, { timeoutSeconds: 1, includeMainAhead: false }),
    commands: () => core.runs.map((run) => run.params.argv.join(" ")),
  };
}

const OLD_RELAUNCH = "acct-run --account acct-old-spare -- old_ai-cmd";
const NEW_RELAUNCH = "acct-run --account acct-new-spare -- new_ai-cmd";

describe("巡检", () => {
  it("标准 5：换完以后下一轮按新的角色表、AI 程序表和账号表重起负责人", async () => {
    const env = await setupPatrol();
    await env.exhaust("t1");
    env.live.current = env.live.next;
    const res = await env.patrol();
    expect(res.ok && res.output.notices.map((n) => n.kind), JSON.stringify(res)).toEqual(["quota_relaunched"]);
    expect(env.commands()).toEqual([NEW_RELAUNCH]);
  });

  it("标准 5：正在进行的那一轮用完旧的，再下一轮才用新的", async () => {
    const env = await setupPatrol();
    await env.exhaust("t1");
    const held = env.holdNext();
    const pending = env.patrol();
    await held.entered;
    env.live.current = env.live.next;
    held.release();
    await pending;
    expect(env.commands()).toEqual([OLD_RELAUNCH]);

    env.clock.advanceMinutes(60);
    await env.exhaust(env.core.runs[0]?.address ?? "");
    await env.patrol();
    expect(env.commands()).toEqual([OLD_RELAUNCH, NEW_RELAUNCH]);
  });
});

it("夹具自检（现在就该过的守卫）：两份配置的四张表和版本号都不一样", async () => {
  const live = await loadLiveConfig();
  const reloaded = await loadOrchestrationConfig();
  expect(new Set([live.initial.version, live.next.version, reloaded.version]).size).toBe(3);
  for (const key of ["roles", "aiPrograms", "workflow", "accountBindings"] as const) {
    expect(live.next[key], key).not.toEqual(live.initial[key]);
  }
});
