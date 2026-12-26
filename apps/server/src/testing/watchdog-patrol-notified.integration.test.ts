import { AgentIdSchema, QuestionIdSchema, WorkGroupRosterDocSchema, workGroupRosterDocName } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createPushInbox } from "./alerts-push-inbox-test-fixture.ts";
import {
  FAST_PATROL_TOML, MIN, NOW, PROJECT_ID, agyAt, bootPatrolRig, claudeAt, herdrStatus, liaisonAt, stopWatchdogScenes,
  waitNextPatrolRound, waitUntil, writeProductRoster, type PatrolRig,
} from "./watchdog-patrol-test-fixture.ts";
import { AGY_QUOTA_BOX, AGY_WORKING } from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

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
    toml: FAST_PATROL_TOML,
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
    toml: FAST_PATROL_TOML,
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

it("巡检中途新登记的成员，终端还活着：角色临时目录不许删", async () => {
  const stagedDir = "/tmp/iso-new-member-staged";
  const groupId = "wg-1965-fresh1";
  const removed: string[] = [];
  const fresh = claudeAt("t-fresh", { labels: { "orca.role": "worker", "orca.name": "fresh-member" } });
  let joined = false;
  const rig = await bootPatrolRig({
    toml: FAST_PATROL_TOML,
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

it("第一次等你推送还在路上时切去干活又进入第二次等你：送到记账必须按推的那一次", async () => {
  const inbox = createPushInbox();
  let pushCalls = 0;
  let resolveFirstStarted: () => void = () => undefined;
  let releaseFirstPush: () => void = () => undefined;
  let resolveFirstDone: () => void = () => undefined;
  const firstPushStarted = new Promise<void>((resolve) => { resolveFirstStarted = resolve; });
  const firstPushGate = new Promise<void>((resolve) => { releaseFirstPush = resolve; });
  const firstPushDone = new Promise<void>((resolve) => { resolveFirstDone = resolve; });
  const customPushFetch: typeof inbox.fetch = async (url, init) => {
    pushCalls += 1;
    if (pushCalls === 1) {
      resolveFirstStarted();
      await firstPushGate;
      const response = await inbox.fetch(url, init);
      resolveFirstDone();
      return response;
    }
    return inbox.fetch(url, init);
  };
  const rig = await bootPatrolRig({
    toml: "[limits]\nsupervisor_interval_seconds = 60\nstall_minutes = 20\nbackground_wait_minutes = 60\n",
    alerts: { pushFetch: customPushFetch },
    terminals: [
      claudeAt("t-solo", {
        status: herdrStatus("working", "claude-code", { msg: "start" }),
        status_ms: NOW - 5 * MIN,
        turn: 1,
        labels: { "orca.name": "solo-blocked" },
      }),
    ],
    screens: { "t-solo": AGY_WORKING },
  });
  const agentId = AgentIdSchema.parse("m1:t-solo");
  await rig.scene.core.setStatus("t-solo", herdrStatus("blocked", "claude-code", { msg: "Waiting for first question" }), NOW);
  await firstPushStarted;

  const workingMs = NOW + 10_000;
  rig.scene.core.clock.nowMs = workingMs;
  await rig.scene.core.setStatus("t-solo", herdrStatus("working", "claude-code", { msg: "Working on task" }), workingMs);
  await waitUntil(() => {
    expect(rig.server.boardService.getAgentRuntime(agentId)?.summary.status).toBe("working");
  }, "等待切回干活生效");
  const workingSinceWallMs = Date.now();
  await waitUntil(() => {
    expect(Date.now() - workingSinceWallMs).toBeGreaterThanOrEqual(20);
  }, "等待切回干活超过提醒锁重置时间");

  const secondBlockedMs = NOW + 60_000;
  const secondSinceIso = new Date(secondBlockedMs).toISOString();
  rig.scene.core.clock.nowMs = secondBlockedMs;
  await rig.scene.core.setStatus("t-solo", herdrStatus("blocked", "claude-code", { msg: "Waiting for second question" }), secondBlockedMs);
  await waitUntil(() => {
    const summary = rig.server.boardService.getAgentRuntime(agentId)?.summary;
    expect(summary?.status).toBe("waiting");
    expect(summary?.statusSince).toBe(secondSinceIso);
  }, "等待第二次等你(乙)生效");

  releaseFirstPush();
  await firstPushDone;

  await waitUntil(() => {
    expect(inbox.requests).toHaveLength(2);
  }, "等待第二次等你(乙)推到手机");
});

it("两个 AI 合成一条推、其中一个带题号：两个都算报过，满时限巡检不再推", async () => {
  const askedId = AgentIdSchema.parse("m1:t-asked");
  const rig = await bootPatrolRig({
    toml: FAST_PATROL_TOML,
    alerts: { rules: { holdMs: { waiting: 20, error: 20, new_reply: 20 }, mergeWindowMs: 300, workingResetMs: 1 } },
    terminals: [claudeAt("t-asked", { labels: { "orca.name": "solo-asked" } }), claudeAt("t-plain", { labels: { "orca.name": "solo-plain" } })],
    screens: { "t-asked": AGY_WORKING, "t-plain": AGY_WORKING },
  });
  vi.spyOn(rig.server.questionService, "findPendingQuestionIdForAgent")
    .mockImplementation((agentId) => (agentId === askedId ? QuestionIdSchema.parse("q:hook-1965") : null));
  for (const address of ["t-asked", "t-plain"]) {
    await rig.scene.core.setStatus(address, herdrStatus("blocked", "claude-code", { msg: "Waiting for the owner" }), NOW);
  }
  await waitUntil(() => { expect(rig.inbox.requests).toHaveLength(1); }, "等待合成的那一条");
  rig.advanceMinutes(10);
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);
  expect(rig.inbox.requests).toHaveLength(1);
});
