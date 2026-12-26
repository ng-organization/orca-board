import { WorkGroupRosterDocSchema, workGroupRosterDocName } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import {
  MIN, NOW, PROJECT_ID, agyAt, bootPatrolRig, claudeAt, herdrStatus, liaisonAt, stopWatchdogScenes,
  waitNextPatrolRound, waitUntil, writeProductRoster, type PatrolRig,
} from "./watchdog-patrol-test-fixture.ts";
import { AGY_QUOTA_BOX, AGY_WORKING, LIAISON_ERROR } from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const FAST_TOML = "[limits]\nsupervisor_interval_seconds = 1\nstall_minutes = 20\nbackground_wait_minutes = 60\n";

const pushesAbout = (rig: PatrolRig, name: string): readonly string[] =>
  rig.readPushes().map((push) => push.body).filter((body) => body.includes(name));

function patchListedTerminal(rig: PatrolRig, address: string, patch: Partial<HerdrTerminal>): void {
  const list = rig.scene.client.listTerminals.bind(rig.scene.client);
  rig.scene.client.listTerminals = async (all) => {
    const listed = await list(all);
    return { ...listed, terminals: listed.terminals.map((term) => (term.address === address ? { ...term, ...patch } : term)) };
  };
}

it("额度报过以后终端崩了：崩溃是另一件事，照样叫醒上级", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-lead", { labels: { "orca.role": "lead", "orca.name": "lead-parent" } }),
      agyAt("t-helper", { parent: "t-lead", status: herdrStatus("error", "agy", { msg: "quota exhausted" }), status_ms: NOW - 5 * MIN, labels: { "orca.name": "helper-crash" } }),
    ],
    screens: { "t-lead": AGY_WORKING, "t-helper": AGY_QUOTA_BOX },
    prepareScene: (scene) => { writeProductRoster(scene, "wg-1965-crash1", "t-lead"); },
  });
  await waitUntil(() => { expect(rig.sentTo("t-lead").join("\n")).toContain("quota exhausted"); }, "等待额度叫醒上级");
  rig.advanceMinutes(10);
  patchListedTerminal(rig, "t-helper", { state: "finished", status: null, exit_code: 1, reason: "exited", finished_ms: rig.scene.core.clock.nowMs });
  await waitUntil(() => { expect(rig.sentTo("t-lead").join("\n")).toContain("unexpected exit"); }, "等待崩溃叫醒上级");
});

it.each([
  { what: "没碰过额度", screen: AGY_WORKING, before: 0 },
  { what: "同一轮里额度报过、又接着干完", screen: AGY_QUOTA_BOX, before: 1 },
])("$what：做完了的「待查看」照样推手机", async ({ screen, before }) => {
  let shown = screen;
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [agyAt("t-solo", { status: herdrStatus("working", "agy", { msg: "start" }), status_ms: NOW - 5 * MIN, turn: 1, labels: { "orca.name": "solo-done" } })],
    screens: { "t-solo": screen },
  });
  rig.scene.client.readTerminalScreen = () => Promise.resolve({ text: shown, complete: true, how: "fake-tail", why: null });
  await waitUntil(() => { expect(pushesAbout(rig, "solo-done")).toHaveLength(before); }, "等待额度推手机");
  await waitNextPatrolRound(rig.server);
  shown = AGY_WORKING;
  rig.advanceMinutes(30);
  await rig.scene.core.setStatus("t-solo", herdrStatus("done", "agy", { msg: "All done" }), rig.scene.core.clock.nowMs);
  await waitUntil(() => { expect(pushesAbout(rig, "solo-done")).toHaveLength(before + 1); }, "等待做完推手机");
});

it("状态提醒那一条没送到手机：不算报过，巡检照样推", async () => {
  const waitMinutes = (await loadOrchestrationConfig({ localOverrideToml: FAST_TOML })).limits.parentWaitMinutes;
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [claudeAt("t-solo", { labels: { "orca.name": "solo-lost" } })],
  });
  const patrolMayRead = Promise.withResolvers<undefined>();
  rig.scene.client.readTerminalScreen = async () => {
    await patrolMayRead.promise;
    return { text: LIAISON_ERROR, complete: true, how: "fake-tail", why: null };
  };
  rig.inbox.script(400);
  await rig.scene.core.setStatus("t-solo", herdrStatus("error", "claude-code", { msg: "API Error: 529 Overloaded" }), NOW);
  await waitUntil(() => { expect(rig.inbox.requests).toHaveLength(1); }, "等待状态提醒那一条发出、被推送服务拒绝");
  rig.inbox.script(201);
  patrolMayRead.resolve(undefined);
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);
  expect(rig.inbox.requests).toHaveLength(1);
  rig.advanceMinutes(waitMinutes - 0.5);
  await waitNextPatrolRound(rig.server);
  expect(rig.inbox.requests).toHaveLength(1);
  rig.advanceMinutes(0.5);
  await waitUntil(() => { expect(rig.inbox.requests).toHaveLength(2); }, "等待巡检补推");
  await waitNextPatrolRound(rig.server);
  expect(rig.inbox.requests).toHaveLength(2);
}, 15_000);

it("巡检中途新登记的成员，终端还活着：角色临时目录不许删", async () => {
  const stagedDir = "/tmp/iso-new-member-staged";
  const groupId = "wg-1965-fresh1";
  const removed: string[] = [];
  const fresh = claudeAt("t-fresh", { labels: { "orca.role": "worker", "orca.name": "fresh-member" } });
  let joined = false;
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-liaison", { project: PROJECT_ID, statusMs: NOW - MIN }),
      claudeAt("t-lead", { labels: { "orca.role": "lead", "orca.name": "lead-fresh" } }),
    ],
    screens: { "t-liaison": AGY_WORKING, "t-lead": AGY_WORKING, "t-fresh": AGY_WORKING },
    prepareScene: (scene) => {
      writeProductRoster(scene, groupId, "t-lead");
      scene.client.execOnMachine = (params) => {
        const command = params.argv.join(" ");
        if (command.startsWith("rm ")) removed.push(command);
        return Promise.resolve(fakeHcExecResult());
      };
    },
  });
  const list = rig.scene.client.listTerminals.bind(rig.scene.client);
  rig.scene.client.listTerminals = async (all) => {
    const listed = await list(all);
    if (joined) return { ...listed, terminals: [...listed.terminals, fresh] };
    joined = true;
    const name = workGroupRosterDocName(groupId);
    const doc = WorkGroupRosterDocSchema.parse(rig.scene.core.base.readDoc(name).value);
    rig.scene.core.base.writeDocDirect(name, {
      ...doc,
      members: [{ terminalId: "m1:t-fresh", agentId: "m1:t-fresh", address: "t-fresh", role: "worker", deliveredReportSeq: 0, aiProgram: "claude", model: "claude-sonnet-5-5", stagedDir }],
    });
    return listed;
  };
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);
  expect(joined).toBe(true);
  expect(removed).toEqual([]);
});
