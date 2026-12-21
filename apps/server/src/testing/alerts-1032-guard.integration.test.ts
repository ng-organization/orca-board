// 验收测试：#1032 标准 3（下）与标准 4——在用看板抑制、连续失败 3 次告警、启动与重连的基线不算新进入
// （#1002 验收转交的补充说明 1、3），以及停服时清掉全部稳住 / 合并计时器。
// 推送「没有发生」用 expectNotWithin：在给定时间里一直等，要求等不到（不按固定毫秒睡）。
import { AlertTriggeredEventSchema, PushDeliveryAlertEventSchema, ReportPresenceOutputSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { isShownReachable, readMembers } from "./agent-machine-reachable-test-fixture.ts";
import {
  LARK, ORION, REMOTE, REMOTE_MACHINE, SETTLE, bootAlertsServer, callOk, cycleTo, eventsAfter, expectNotWithin, openBoardStream,
  pairAndSubscribe, pushStatusOf, runAlertsCleanups, waitForAgentStatus, waitForEvent, type AlertsEnv,
} from "./alerts-1032-test-fixture.ts";
import type { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";

afterEach(runAlertsCleanups);

const TWO_MINUTES_MS = 120_000;

function alertFor(stream: BoardStream, from: number, agentId: string): Promise<unknown> {
  return waitForEvent(stream, from, AlertTriggeredEventSchema, (e) => e.items.some((i) => i.agentId === agentId), `alert_triggered for ${agentId}`);
}

async function waitForPushCount(env: AlertsEnv, endpoint: string, count: number): Promise<void> {
  await vi.waitFor(() => { expect(env.inbox.to(endpoint)).toHaveLength(count); }, SETTLE);
}

function reportPresence(env: AlertsEnv, token: string, body: Record<string, unknown>): Promise<ReturnType<typeof ReportPresenceOutputSchema.parse>> {
  return callOk(env, "POST", "/alerts/presence", token, ReportPresenceOutputSchema, body);
}

it("#1032 标准 3-④：任一设备在用看板时 AI 提醒照发 SSE、不推手机；上报不可见或两分钟没动过以后手机推送恢复", async () => {
  const env = await bootAlertsServer();
  const stream = await openBoardStream(env);
  const { sub: phone } = await pairAndSubscribe(env, "Phone 1032", "web.push.apple.com", "mobile");
  const { device: laptop } = await pairAndSubscribe(env, "Laptop 1032", "fcm.googleapis.com", "desktop");

  const using = await reportPresence(env, laptop.token, { visible: true });
  expect(using.pushSuppressed).toBe(true);
  expect(Date.parse(using.suppressUntil ?? "")).toBeGreaterThan(Date.parse(using.serverTime));
  let from = stream.frames.length;
  await env.core.setStatus(LARK.address, "error");
  await alertFor(stream, from, LARK.id);
  await expectNotWithin(() => env.inbox.to(phone.endpoint).length > 0, 300, "no phone push while the laptop is using the board");

  expect((await reportPresence(env, laptop.token, { visible: false })).pushSuppressed).toBe(false);
  from = stream.frames.length;
  await cycleTo(env, LARK, "blocked", "auth");
  await alertFor(stream, from, LARK.id);
  await waitForPushCount(env, phone.endpoint, 1);

  const idle = new Date(env.clock.now().getTime() - TWO_MINUTES_MS - 60_000).toISOString();
  expect((await reportPresence(env, laptop.token, { visible: true, interactedAt: idle })).pushSuppressed, "visible but untouched for 3 minutes").toBe(false);
  await cycleTo(env, LARK, "error");
  await waitForPushCount(env, phone.endpoint, 2);

  const host = await reportPresence(env, env.server.ownerToken, { visible: true });
  expect(host.pushSuppressed, "the host board (no device id) also counts as using the board").toBe(true);
  expect((await reportPresence(env, env.server.ownerToken, { visible: false })).pushSuppressed).toBe(false);
});

it("#1032 标准 3-⑤：推手机连续失败 3 次后设备列表要求重开提醒，SSE 收到 push_delivery_alert（consecutive_failures）", async () => {
  const env = await bootAlertsServer();
  const stream = await openBoardStream(env);
  const { device, sub } = await pairAndSubscribe(env, "Phone 1032", "web.push.apple.com", "mobile");
  env.inbox.answerNext(sub.endpoint, 403, 3);
  const from = stream.frames.length;

  await cycleTo(env, LARK, "error");
  await waitForPushCount(env, sub.endpoint, 1);
  await cycleTo(env, LARK, "blocked", "question");
  await waitForPushCount(env, sub.endpoint, 2);
  expect(await pushStatusOf(env, device.deviceId)).toMatchObject({ consecutiveFailures: 2, needsReenableAlert: false, lastPushStatus: "failed" });
  expect(eventsAfter(stream, from, PushDeliveryAlertEventSchema), "no warning before the third failure").toHaveLength(0);

  await cycleTo(env, LARK, "error");
  await waitForPushCount(env, sub.endpoint, 3);
  const warning = await waitForEvent(stream, from, PushDeliveryAlertEventSchema, (e) => e.deviceId === device.deviceId, "push_delivery_alert");
  expect(warning).toMatchObject({ reason: "consecutive_failures", consecutiveFailures: 3, deviceName: "Phone 1032" });
  expect(await pushStatusOf(env, device.deviceId)).toMatchObject({ subscribed: true, consecutiveFailures: 3, needsReenableAlert: true, lastPushStatus: "failed" });
});

async function waitForRemoteReachable(env: AlertsEnv, reachable: boolean): Promise<void> {
  await vi.waitFor(async () => {
    const members = await readMembers(env.server);
    expect(isShownReachable(members.get(REMOTE.id)), `${REMOTE.id} reachable on /api/agents`).toBe(reachable);
    expect(members.get(REMOTE.id)?.status).toBe("waiting");
  }, SETTLE);
}

it("#1032 补充说明 1、3：启动时已在等你的 AI、远端机器连上时状态没变的 AI、herdr-core 重连快照都不算新进入；之后真变化照常提醒且计数含远端", async () => {
  const env = await bootAlertsServer({
    ais: [{ ...LARK, state: "blocked", kind: "question" }, { ...REMOTE, state: "blocked" }],
    machines: { [REMOTE_MACHINE]: "unreachable" },
  });
  const stream = await openBoardStream(env);
  const { sub } = await pairAndSubscribe(env, "Phone 1032", "web.push.apple.com", "mobile");
  await waitForAgentStatus(env, LARK.id, "waiting");
  await waitForRemoteReachable(env, false);

  const from = stream.frames.length;
  env.core.setMachineState(REMOTE_MACHINE, "connected");
  await waitForRemoteReachable(env, true);
  await env.core.resendSnapshot();
  const silent = (): boolean => eventsAfter(stream, from, AlertTriggeredEventSchema).length > 0 || env.inbox.received.length > 0;
  await expectNotWithin(silent, 400, "no alert for states that were already there before the backend saw them");

  await env.core.setStatus(REMOTE.address, "error");
  const alert = await waitForEvent(stream, from, AlertTriggeredEventSchema, (e) => e.items.some((i) => i.agentId === REMOTE.id), "alert_triggered for the remote AI");
  expect(alert).toMatchObject({ severity: "error", agentCount: 1, unreadCounts: { total: 2, waiting: 1, error: 1, newReply: 0 } });
  await waitForPushCount(env, sub.endpoint, 1);
});

/** 本进程里还挂着的计时器个数（稳住、合并、干活重置计时器都算在内）。 */
function activeTimeouts(): number {
  return process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
}

it("#1032 标准 4：有 AI 正在稳住、合并窗里还压着提醒时 server.stop() 正常结束、不留计时器，停服后不再有任何推送", async () => {
  const timersBefore = activeTimeouts();
  const env = await bootAlertsServer({ rules: { holdMs: { error: 20, new_reply: 400, waiting: 400 }, mergeWindowMs: 250 } });
  const { sub } = await pairAndSubscribe(env, "Phone 1032", "web.push.apple.com", "mobile");
  await env.core.setStatus(LARK.address, "error");
  await waitForPushCount(env, sub.endpoint, 1);

  await env.core.setStatus(ORION.address, "done");
  await cycleTo(env, LARK, "error");
  await waitForAgentStatus(env, ORION.id, "new_reply");
  await waitForAgentStatus(env, LARK.id, "error");
  await env.server.stop();
  expect(env.server.isShuttingDown()).toBe(true);
  expect(activeTimeouts(), "server.stop() cleared every hold / merge / working-reset timer").toBeLessThanOrEqual(timersBefore);
  await expectNotWithin(() => env.inbox.received.length > 1, 900, "no delayed push after server.stop()");
});
