// #1854 验收测试（先红后绿，不改产品代码）：
// 负责人别锁在主控机，整组能放在同一台开发设备（box2）上跑。
// 照现有跨机、起组、换号重起、合并的集成测试夹具搭建，不连真网络、不用 ssh。
import { LOCAL_MACHINE_CODE, WorkGroupRosterDocSchema, deriveLocalProjectId } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MERGE_REMOTE } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { StartServerOptions } from "../index.ts";
import { REMOTE, REMOTE_ID, LOCAL_CORE_ID } from "./work-group-core-test-fixture.ts";
import {
  PROJECT_ID, SETTLE, allSlotRefs, boot, call, donePayload, entrySeqs, inboxEntries, okJson, report, runCleanups,
} from "./work-groups-805-test-fixture.ts";
import {
  expectRefused, roleToken, spawn, spawnOk, workerBody,
} from "./work-groups-855-test-fixture.ts";
import {
  PR, adapterFor, createFakeGithub, runMergeCleanups,
} from "./work-group-merge-fake-github-test-fixture.ts";
import { mergeOutput, mergeRequest } from "./work-group-merge-test-fixture.ts";
import {
  bootRelaunch, relaunchLead,
} from "./work-groups-lead-relaunch-test-fixture.ts";
import {
  ACCOUNT, createLaunchHarness, directOk, isMasterRun, launchedNamed, runLaunchCleanups, startDirect,
  type LaunchHarness,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";
import { ALTERNATE_ACCOUNTS, LEAD_ACCOUNT } from "./work-groups-supervisor-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runLaunchCleanups();
  await runCleanups();
});

const PROJECT_ON_GITHUB: NonNullable<StartServerOptions["projectResolver"]> = {
  lookupRemoteRepo: (projectId) => Promise.resolve(projectId === PROJECT_ID ? MERGE_REMOTE : null),
  resolveProject: ({ machineCode, cwd }) =>
    Promise.resolve({ kind: "local", name: "work", machineCode, id: deriveLocalProjectId(machineCode, cwd) }),
  clearCache: () => undefined,
};

function remoteLeadToml(extra: string = ""): string {
  const binding = (machineId: string, alias: string, ref: string): string[] => [
    "[[account_bindings]]",
    `machine_id = "${machineId}"`,
    `account_alias = "${alias}"`,
    'adapter = "agy_swap"',
    `account_ref = "${ref}"`,
  ];
  return [
    "[ai_programs.agy]",
    'model_check_command = ["agy", "models", "--plain"]',
    "[roles.lead]",
    `machine = "${REMOTE}"`,
    `account_alias = "${ACCOUNT}"`,
    "[roles.worker]",
    `machine = "${REMOTE}"`,
    `account_alias = "${ACCOUNT}"`,
    ...binding(LOCAL_CORE_ID, ACCOUNT, "1"),
    ...binding(REMOTE_ID, ACCOUNT, "1"),
    extra,
    "",
  ].join("\n");
}

function machineOfAddress(address: string): string {
  return address.includes("/") ? address.split("/")[0] ?? LOCAL_MACHINE_CODE : LOCAL_MACHINE_CODE;
}

/** 永远成立：一个组里所有活着的终端（负责人与全部组员）都在同一台设备上。 */
async function assertGroupAllOnSameMachine(
  h: LaunchHarness,
  groupId: string,
  expectedMachine: string,
): Promise<void> {
  const { terminals } = await h.core.client.listTerminals(true);
  const groupTerminals = terminals.filter((t) => t.state === "live" && t.labels["group"] === groupId);
  expect(groupTerminals.length, `group ${groupId} should have at least one live terminal`).toBeGreaterThan(0);
  const machines = groupTerminals.map((t) => ({ address: t.address, role: t.labels["orca.role"], machine: machineOfAddress(t.address) }));
  const wrong = machines.filter((m) => m.machine !== expectedMachine);
  expect(wrong, `every member of group ${groupId} must stay on ${expectedMachine}, got ${JSON.stringify(machines)}`).toEqual([]);
}

describe("#1854 负责人在开发设备上运行，整组同机", () => {
  it("起组时负责人和组员都落在开发设备 box2 上，不落到主控机 m1", async () => {
    const h = await createLaunchHarness();
    const { server } = await boot(h, remoteLeadToml(), h.launch);

    const startRes = await startDirect(server, { machine: REMOTE, name: "lead-box2" });
    const started = directOk(startRes, "workGroups.start on box2");
    const lead = launchedNamed(h, "lead-box2");
    expect(isMasterRun(lead), `lead must run on ${REMOTE}, got on=${String(lead.params.on)}`).toBe(false);
    expect(lead.params.on).toBe(REMOTE);

    spawnOk(await spawn(server, started.groupId, workerBody({ name: "wk-box2", machine: undefined })), "spawn worker");
    const worker = launchedNamed(h, "wk-box2");
    expect(worker.params.on).toBe(REMOTE);

    await assertGroupAllOnSameMachine(h, started.groupId, REMOTE);
  });

  it("开发设备断开时当场拒起（4xx、不排队、不退回主控机 m1）", async () => {
    const h = await createLaunchHarness();
    const { server } = await boot(h, remoteLeadToml(), h.launch);
    const groupsBefore = okJson(await call(server, "GET", "/work-groups"), "workGroups.list before");
    const slotsBefore = await allSlotRefs(server);

    await h.core.setRemoteState("unreachable");
    const res = await startDirect(server, { machine: REMOTE, name: "lead-while-offline" });

    // 不能悄悄在主控机起负责人
    const masterLeads = h.launch.spawn.started().filter((run) => run.params.labels?.["orca.role"] === "lead" && isMasterRun(run));
    expect(masterLeads, "lead must not fall back to master machine m1 when dev machine is disconnected").toEqual([]);

    // 当场拒绝：明确 4xx、写明哪台设备断开了及怎么办，绝不说在排队
    expect(res.status, `expected 4xx refusal while ${REMOTE} is unreachable, got HTTP ${String(res.status)}: ${res.text}`).toBeGreaterThanOrEqual(400);
    expect(res.status, `expected 4xx refusal while ${REMOTE} is unreachable, got HTTP ${String(res.status)}: ${res.text}`).toBeLessThan(500);
    // 对外返回里的设备名会被 lossless-scrub 按规则换成登记的代号（box2 → m2）
    expect(res.text).toContain("m2");
    expect(res.text).toMatch(/断开|unreachable|disconnected/iu);
    expect(res.text).toMatch(/重连|reconnect/iu);
    expect(res.text).not.toMatch(/排队|queue|queued/iu);

    // 不留任何存下来的请求：没建出工作组、没占名额
    const groupsAfter = okJson(await call(server, "GET", "/work-groups"), "workGroups.list after");
    expect(groupsAfter, "refused start must not create a work group").toEqual(groupsBefore);
    expect(await allSlotRefs(server), "refused start must not occupy any slot").toEqual(slotsBefore);

    // 随后让设备重新连上并推进后台，也不会自己起出任何终端
    await h.core.setRemoteState("connected");
    await vi.waitFor(async () => {
      const machines = await h.core.client.listMachines();
      expect(machines.find((m) => m.name === REMOTE)?.state).toBe("connected");
      const groupsAfterReconnect = okJson(await call(server, "GET", "/work-groups"), "workGroups.list after reconnect");
      expect(groupsAfterReconnect, "reconnecting must not create a work group from a refused start").toEqual(groupsBefore);
    }, SETTLE);
    expect(h.launch.spawn.started(), "reconnecting must not auto-spawn any terminal from a refused start").toEqual([]);
  });

  it("永远成立：起组、加人、换号重起、返工接回全流程里，组内成员始终都在 box2", async () => {
    const github = createFakeGithub({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending] });
    const remoteBindings = [LEAD_ACCOUNT, ...ALTERNATE_ACCOUNTS].map((alias, idx) => [
      "[[account_bindings]]",
      `machine_id = "${REMOTE_ID}"`,
      `account_alias = "${alias}"`,
      'adapter = "agy_swap"',
      `account_ref = "${String(idx + 1)}"`,
    ].join("\n"));

    const rig = await bootRelaunch({
      toml: (base) => {
        const leadHeader = `[roles.lead]\naccount_alias = "${LEAD_ACCOUNT}"`;
        if (!base.includes(leadHeader)) throw new Error("base orchestration.toml missing expected [roles.lead] block");
        const patched = base.replace(
          leadHeader,
          `[roles.lead]\nmachine = "${REMOTE}"\naccount_alias = "${LEAD_ACCOUNT}"`,
        );
        return [
          patched,
          ...remoteBindings,
          "[roles.worker]",
          `machine = "${REMOTE}"`,
          `account_alias = "${LEAD_ACCOUNT}"`,
          "",
        ].join("\n");
      },
    });

    // 1) 起组（负责人落在 box2）
    const startRes = await startDirect(rig.server, { machine: REMOTE, name: "lead-inv" });
    const started = directOk(startRes, "start on box2");
    const lead = rig.h.spawn.started().find((r) => r.params.labels?.["orca.name"] === "lead-inv");
    expect(lead, "lead should be launched on box2").toBeDefined();
    expect(lead?.params.on).toBe(REMOTE);

    const checkSameMachine = async (): Promise<void> => {
      const { terminals } = await rig.h.core.client.listTerminals(true);
      const live = terminals.filter((t) => t.state === "live" && t.labels["group"] === started.groupId);
      expect(live.length).toBeGreaterThan(0);
      expect(live.filter((t) => machineOfAddress(t.address) !== REMOTE)).toEqual([]);
    };

    await checkSameMachine();

    // 2) 加人（同机成功，跨到 m1 拒派）
    spawnOk(await spawn(rig.server, started.groupId, workerBody({ name: "wk-inv-1", machine: REMOTE })), "spawn on box2");
    await checkSameMachine();

    const crossRes = await spawn(rig.server, started.groupId, workerBody({ name: "wk-wrong-m1", machine: LOCAL_MACHINE_CODE }));
    expectRefused(crossRes, "cross-machine member into box2 group", /\bm2|box2|same machine|同一台/iu);
    await checkSameMachine();

    // 3) 换号重起（新负责人仍落在 box2）
    if (lead === undefined) throw new Error("expected lead-inv to be launched on box2");
    const nextLead = await relaunchLead(rig, lead.address);
    expect(nextLead.params.on, "relaunched lead must stay on box2").toBe(REMOTE);
    await checkSameMachine();

    // 4) 返工接回（再派一个工人接手，仍落在 box2）
    spawnOk(await spawn(rig.server, started.groupId, workerBody({ name: "wk-rework", machine: REMOTE })), "spawn rework worker");
    await checkSameMachine();

    expect(github.mergeCalls()).toEqual([]);
  });

  it("负责人在 box2 上：照样起得了自己组的人、收得到上报、送得了合并、解散得干净且两台不留终端", async () => {
    const github = createFakeGithub({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.merged] });
    const h = await createLaunchHarness();
    const { server } = await boot(h, remoteLeadToml(), h.launch, {
      projectResolver: PROJECT_ON_GITHUB,
      githubMergeAdapter: adapterFor(github),
      mergePollIntervalMs: 25,
    });

    // 起组：负责人落在 box2
    const started = directOk(await startDirect(server, { machine: REMOTE, name: "lead-e2e" }), "start lead on box2");
    const lead = launchedNamed(h, "lead-e2e");
    expect(lead.params.on).toBe(REMOTE);

    // 负责人用自己的角色凭证起自己组的人
    const leadTok = roleToken(server, "lead", started.groupId);
    spawnOk(await spawn(server, started.groupId, workerBody({ name: "wk-e2e", machine: REMOTE }), leadTok), "lead spawns worker");
    const worker = launchedNamed(h, "wk-e2e");
    expect(worker.params.on).toBe(REMOTE);

    // 工人上报 done：收件箱记下、负责人收到叫醒消息
    const fromId = `m2:${worker.address.split("/")[1] ?? worker.address}`;
    okJson(await report(server, started.groupId, fromId, 1, donePayload("1854")), "worker report done");
    expect(entrySeqs(inboxEntries(h, started.groupId))).toContain(1);
    await vi.waitFor(() => {
      expect(h.core.sendsTo(lead.address).length, "remote lead must receive wake-up send").toBeGreaterThanOrEqual(1);
    }, SETTLE);

    // 送合并：合并成功并通知远端负责人
    const mergeRes = mergeOutput(await mergeRequest(server, started.groupId, {}, leadTok), "lead submits merge");
    expect(mergeRes.status).toBe("merged");

    // 核对花名册负责人指向远端终端
    const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${started.groupId}`).value);
    expect(roster.leadTerminalId).toContain("m2:");

    // 解散干净：两台（m1 与 box2）都不留本组终端
    okJson(await call(server, "POST", `/work-groups/${started.groupId}/disband`, { force: false }), "disband");
    await vi.waitFor(async () => {
      const { terminals } = await h.core.client.listTerminals(true);
      const leftover = terminals.filter((t) => t.state === "live" && t.labels["group"] === started.groupId);
      expect(leftover, `expected no leftover live terminals on either m1 or ${REMOTE}`).toEqual([]);
    }, SETTLE);
  });
});
