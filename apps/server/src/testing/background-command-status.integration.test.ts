// 不变式：经真实后台 HTTP、SSE 事件流与手机网页推送全链路观测，只要终端（本机或远端）仍有未结束的后台任务记录在跑，哪怕终端自身报了 done 或交办人调了标为已查看接口，看板接口与事件流都不出现「待查看」（new_reply）或「完成」（idle），也不触发「待查看」提醒或手机推送；后台任务全部结束且 AI 停下后才进入待查看并只推一次，标为已查看后变为完成；状态缺失、远端断连或列表不可读时一律报未知 / 对应电脑连不上 / 503 不可用，绝不当成没有后台活。
import { AlertTriggeredEventSchema, parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { isShownReachable } from "./agent-machine-reachable-test-fixture.ts";
import { SETTLE, eventsAfter, expectNotWithin, waitForEvent } from "./alerts-server-test-fixture.ts";
import {
  LOCAL_LEAD,
  LOCAL_WORKER,
  REMOTE_MACHINE,
  REMOTE_WORKER,
  bootBackgroundStatusServer,
  callOwnerGet,
  markAgentReadOverHttp,
  readAgentOnServer,
  stopBackgroundStatusEnvs,
  waitForDecryptedPushes,
  type AgentHandle,
  type BackgroundStatusCore,
  type BackgroundStatusEnv,
  type BackgroundTerminalSeed,
  type BootBackgroundStatusOptions,
  type StatusUpdateInput,
} from "./background-command-status-test-fixture.ts";

afterEach(stopBackgroundStatusEnvs);

const RUNNING_BG: Readonly<Record<string, HerdrStatus>> = {
  bgSuite: { state: "working", app: "claude-code", title: "pnpm test" },
};

it("本机 AI 状态变 done 但还有后台任务在跑时：看板保持处理中、标已查看也不变完成、不发 SSE 提醒与手机推送；后台跑完 AI 停下后才变待查看并只推一次，再标已查看后变完成", async () => {
  const worker: AgentHandle = LOCAL_WORKER;
  const options: BootBackgroundStatusOptions = {
    seeds: [
      {
        address: worker.address,
        name: worker.name,
        turn: 0,
        status: { state: "working", app: "claude-code", msg: "Running verification" },
      },
    ],
  };
  const env: BackgroundStatusEnv = await bootBackgroundStatusServer(options);
  const coreRef: BackgroundStatusCore = env.core;
  const from = env.stream.frames.length;

  const parkedWithBg: StatusUpdateInput = {
    status: { state: "done", app: "claude-code" },
    records: RUNNING_BG,
  };
  await coreRef.reportStatus(LOCAL_WORKER.address, parkedWithBg);

  const whileBgRunning = await readAgentOnServer(env, LOCAL_WORKER.id);
  expect(whileBgRunning.status).toBe("working");

  await markAgentReadOverHttp(env, LOCAL_WORKER.id);
  expect((await readAgentOnServer(env, LOCAL_WORKER.id)).status).toBe("working");

  const prematureAlert = (): boolean =>
    eventsAfter(env.stream, from, AlertTriggeredEventSchema).length > 0 ||
    env.inbox.to(env.phone.endpoint).length > 0;
  await expectNotWithin(prematureAlert, 250, "no new_reply alert or push while background task is still running");

  await coreRef.reportStatus(LOCAL_WORKER.address, {
    status: { state: "working", app: "claude-code", msg: "Summarizing suite results" },
  });
  await coreRef.reportStatus(LOCAL_WORKER.address, {
    status: { state: "done", app: "claude-code" },
  });

  await vi.waitFor(async () => {
    expect((await readAgentOnServer(env, LOCAL_WORKER.id)).status).toBe("new_reply");
  }, SETTLE);

  const alert = await waitForEvent(
    env.stream,
    from,
    AlertTriggeredEventSchema,
    (ev) => ev.items.some((item) => item.agentId === LOCAL_WORKER.id),
    "alert_triggered after background command completed",
  );
  expect(alert).toMatchObject({ severity: "new_reply", agentCount: 1 });

  const bodies = await waitForDecryptedPushes(env, 1);
  expect(bodies[0]).toContain(LOCAL_WORKER.name);

  await coreRef.resendSnapshot();
  await markAgentReadOverHttp(env, LOCAL_WORKER.id);
  expect((await readAgentOnServer(env, LOCAL_WORKER.id)).status).toBe("idle");
  await expectNotWithin(
    () => env.inbox.to(env.phone.endpoint).length > 1,
    250,
    "at most one push for the completed round",
  );
});

it("远端电脑上的 AI 状态是 done 且带后台任务记录时：远端 AI 保持处理中、本机父终端继续显示等手下、不推提醒；远端后台跑完停下后才推一次并解除等手下", async () => {
  const leadSeed: BackgroundTerminalSeed = {
    address: LOCAL_LEAD.address,
    name: LOCAL_LEAD.name,
    turn: 1,
    labels: { "herdr.seen": "1", "orca.role": "lead" },
    status: { state: "done", app: "claude-code" },
  };
  const remoteSeed: BackgroundTerminalSeed = {
    address: REMOTE_WORKER.address,
    name: REMOTE_WORKER.name,
    parent: LOCAL_LEAD.address,
    turn: 0,
    status: { state: "working", app: "claude-code" },
  };
  const env = await bootBackgroundStatusServer({
    seeds: [leadSeed, remoteSeed],
    machines: { [REMOTE_MACHINE]: "connected" },
  });
  const from = env.stream.frames.length;

  await env.core.reportStatus(REMOTE_WORKER.address, {
    status: { state: "done", app: "claude-code" },
    records: RUNNING_BG,
  });

  const remoteDuringBg = await readAgentOnServer(env, REMOTE_WORKER.id);
  const leadDuringBg = await readAgentOnServer(env, LOCAL_LEAD.id);
  expect({
    remoteStatus: remoteDuringBg.status,
    remoteReachable: isShownReachable(remoteDuringBg),
    leadWaitingKind: leadDuringBg.waitingOn?.kind ?? null,
  }).toEqual({
    remoteStatus: "working",
    remoteReachable: true,
    leadWaitingKind: "children",
  });

  await expectNotWithin(
    () =>
      eventsAfter(env.stream, from, AlertTriggeredEventSchema).length > 0 ||
      env.inbox.to(env.phone.endpoint).length > 0,
    250,
    "no new_reply push while remote AI still has a running background task",
  );

  await env.core.reportStatus(REMOTE_WORKER.address, {
    status: { state: "working", app: "claude-code", msg: "Writing remote report" },
  });
  await env.core.reportStatus(REMOTE_WORKER.address, {
    status: { state: "done", app: "claude-code" },
  });

  await vi.waitFor(async () => {
    expect((await readAgentOnServer(env, REMOTE_WORKER.id)).status).toBe("new_reply");
    expect((await readAgentOnServer(env, LOCAL_LEAD.id)).waitingOn ?? null).toBeNull();
  }, SETTLE);

  const bodies = await waitForDecryptedPushes(env, 1);
  expect(bodies[0]).toContain(REMOTE_WORKER.name);
});

it("查不了时写没查到、不当成没有：终端无状态报 unreported，远端断连标 machineReachable=false 且不误推完成，列表查不到时巡检接口回 503", async () => {
  const env = await bootBackgroundStatusServer({
    seeds: [
      {
        address: LOCAL_WORKER.address,
        name: LOCAL_WORKER.name,
        turn: 2,
        reported: true,
        status: null,
        records: {},
      },
      {
        address: REMOTE_WORKER.address,
        name: REMOTE_WORKER.name,
        turn: 1,
        status: { state: "done", app: "claude-code" },
        records: RUNNING_BG,
      },
    ],
    machines: { [REMOTE_MACHINE]: "connected" },
  });
  const from = env.stream.frames.length;

  expect((await readAgentOnServer(env, LOCAL_WORKER.id)).status).toBe("unreported");

  env.core.setMachineState(REMOTE_MACHINE, "unreachable");
  await env.core.resendSnapshot();
  await vi.waitFor(async () => {
    const remote = await readAgentOnServer(env, REMOTE_WORKER.id);
    expect(isShownReachable(remote)).toBe(false);
  }, SETTLE);

  await expectNotWithin(
    () =>
      eventsAfter(env.stream, from, AlertTriggeredEventSchema).length > 0 ||
      env.inbox.to(env.phone.endpoint).length > 0,
    250,
    "no false completion alert when status is unreported or remote machine disconnects",
  );

  env.core.failListTerminals(new Error("herdr socket unavailable"));
  const inspectRes = await callOwnerGet(env, "/watchdog/inspect");
  expect(inspectRes.status).toBe(503);
  expect(parseJson(inspectRes.text, z.looseObject({ code: z.string() })).code).toBe(
    "BACKEND_UNAVAILABLE",
  );
});
