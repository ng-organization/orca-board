// 提醒接口（HTTP 端到端）：谁能调、订阅管理、测试提醒的投递结果、撤设备。
// 真起后台（startServer）+ 假 herdr-core（看板上有两个 AI）+ 假推送服务，不发外网。
import {
  ALLOWED_PUSH_ENDPOINT_HOSTS, AlertTriggeredEventSchema, DEFAULT_VAPID_SUBJECT, GetPushConfigOutputSchema, PushDeliveryAlertEventSchema,
  ReportPresenceOutputSchema, RevokeDeviceOutputSchema, SendTestPushOutputSchema, SubscribePushOutputSchema, UnsubscribePushOutputSchema,
  contract, listContractProcedures,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { issueHookToken } from "../device-pairing-test-fixture.ts";
import { deviceApi } from "../device-revoke-test-fixture.ts";
import { createSubscription, openPush, subscribeBody, type FakeSubscription } from "./alerts-push-inbox-test-fixture.ts";
import {
  LARK, ORION, PROJECT_NAME, SECRET_COMMAND, SECRET_TITLE, SETTLE, bootAlertsServer, callOk, callRaw, cycleTo, eventsAfter, listDevices,
  openBoardStream, pairAndSubscribe, pairDevice, pushStatusOf, runAlertsCleanups, statusAndCode, waitForEvent,
  type AlertsEnv, type PairedDevice,
} from "./alerts-server-test-fixture.ts";

afterEach(runAlertsCleanups);

const NEVER_PUSHED = {
  lastPushStatus: null, lastPushAt: null, lastSuccessAt: null, consecutiveFailures: 0, needsReenableAlert: false, staleReminderSuggested: false,
} as const;

function sendTestPush(env: AlertsEnv, caller: PairedDevice, deviceId: string): ReturnType<typeof callRaw> {
  return callRaw(env, "POST", "/alerts/push/test", caller.token, { deviceId });
}

/** 给设备自己发一条测试提醒，要求接口 200 且投递结果是 `status` / `httpStatus`。 */
async function expectTestPush(env: AlertsEnv, phone: PairedDevice, status: string, httpStatus: number): Promise<void> {
  const sent = await callOk(env, "POST", "/alerts/push/test", phone.token, SendTestPushOutputSchema, { deviceId: phone.deviceId });
  expect(sent).toMatchObject({ deviceId: phone.deviceId, status, httpStatus });
}

/** 测试提醒的载荷：合法加密 + VAPID 签名，内容中性，不带任何项目名、AI 名、命令或标题原文。 */
function expectNeutralTestPush(env: AlertsEnv, sub: FakeSubscription, index: number, vapidPublicKey: string): void {
  const push = env.inbox.to(sub.endpoint)[index];
  if (push === undefined) throw new Error(`no push #${String(index)} to ${sub.endpoint}`);
  const opened = openPush(push, sub);
  expect(opened.vapidKey, "signed with the current VAPID key").toBe(vapidPublicKey);
  expect(opened.claims.sub, "neutral VAPID sub").toBe(DEFAULT_VAPID_SUBJECT);
  const nowSec = Math.floor(env.clock.now().getTime() / 1000);
  expect(opened.claims.exp).toBeGreaterThan(nowSec);
  expect(opened.claims.exp).toBeLessThanOrEqual(nowSec + 24 * 60 * 60);
  for (const leaked of [LARK.name, ORION.name, PROJECT_NAME, SECRET_COMMAND, SECRET_TITLE, "secret"]) {
    expect(opened.plaintext.toLowerCase(), `test push leaks "${leaked}"`).not.toContain(leaked.toLowerCase());
  }
}

interface SafeParseLike {
  safeParse(data: unknown): { readonly success: boolean };
}

function isSafeParseLike(val: unknown): val is SafeParseLike {
  return typeof val === "object" && val !== null && typeof Reflect.get(val, "safeParse") === "function";
}

function buildOpenedProbeBody(): Record<string, unknown> {
  const proc = listContractProcedures(contract).find(
    ({ procedure }) => procedure["~orpc"].route.method === "POST" && procedure["~orpc"].route.path === "/alerts/opened",
  );
  const rawSchema: unknown = proc?.procedure["~orpc"].inputSchema;
  const shape: unknown = isSafeParseLike(rawSchema) ? Reflect.get(rawSchema, "shape") : null;
  const keys = typeof shape === "object" && shape !== null ? Object.keys(shape).filter((k) => k !== "agentId") : [];
  const pair = isSafeParseLike(rawSchema)
    ? keys.flatMap((r) => keys.filter((s) => s !== r).map((s) => [r, s] as const))
        .find(([r, s]) => rawSchema.safeParse({ agentId: "m1:t1", [r]: "pickup", [s]: "0.1.0" }).success)
    : undefined;
  return pair !== undefined ? { agentId: "m1:t1", [pair[0]]: "pickup", [pair[1]]: "0.1.0" } : { agentId: "m1:t1", route: "pickup", swVersion: "0.1.0" };
}

it("七个提醒接口都只认交办人：不带凭证、凭证无效回 401，AI 自己的凭证回 403", async () => {
  const env = await bootAlertsServer();
  const phone = await pairDevice(env, "Phone");
  const routes = [
    ["GET", "/alerts/push/config", undefined],
    ["POST", "/alerts/push/subscribe", subscribeBody(createSubscription("web.push.apple.com", "stranger"))],
    ["DELETE", "/alerts/push/subscribe", undefined],
    ["POST", "/alerts/push/test", { deviceId: phone.deviceId }],
    ["POST", "/alerts/push/rotate-vapid", undefined],
    ["POST", "/alerts/presence", { visible: true }],
    ["POST", "/alerts/opened", buildOpenedProbeBody()],
  ] as const;
  const callers = [
    ["no credential", {}, { status: 401, code: "UNAUTHORIZED" }],
    ["unknown token", { token: "not-an-issued-token" }, { status: 401, code: "UNAUTHORIZED" }],
    ["AI credential", { token: issueHookToken(env.server) }, { status: 403, code: "FORBIDDEN" }],
  ] as const;
  for (const [who, credential, refused] of callers) {
    for (const [method, path, body] of routes) {
      const res = await deviceApi(env.server, method, path, { ...credential, ...(body !== undefined ? { body } : {}) });
      expect(statusAndCode(res), `${method} ${path} with ${who}`).toEqual(refused);
    }
  }
});

it("配对设备拿到合法 VAPID 公钥与中性 sub，白名单订阅登记成功；非白名单地址、无设备的宿主凭证被 400 拒收；设备列表带推送状态，31 天没推过的提示重开", async () => {
  const env = await bootAlertsServer();
  const phone = await pairDevice(env, "Phone");
  const laptop = await pairDevice(env, "Laptop");

  const config = await callOk(env, "GET", "/alerts/push/config", phone.token, GetPushConfigOutputSchema);
  const key = Buffer.from(config.vapidPublicKey, "base64url");
  expect(key.length === 65 && key[0] === 0x04, "VAPID public key is a 65-byte uncompressed P-256 point").toBe(true);
  expect(config.subject).toBe(DEFAULT_VAPID_SUBJECT);
  expect(config.allowedEndpointHosts).toEqual([...ALLOWED_PUSH_ENDPOINT_HOSTS]);

  const sub = createSubscription("web.push.apple.com", "phone");
  const subscribed = await callOk(env, "POST", "/alerts/push/subscribe", phone.token, SubscribePushOutputSchema, subscribeBody(sub));
  expect(subscribed).toMatchObject({ deviceId: phone.deviceId, vapidPublicKey: config.vapidPublicKey });

  for (const endpoint of ["https://evil.example/push", "https://web.push.apple.com.evil.example/x", "http://web.push.apple.com/x"]) {
    const rejected = await callRaw(env, "POST", "/alerts/push/subscribe", laptop.token, { ...subscribeBody(sub), endpoint });
    expect(rejected.status, `subscribe ${endpoint} → ${rejected.text.slice(0, 200)}`).toBe(400);
  }
  const hostSubscribe = await callRaw(env, "POST", "/alerts/push/subscribe", env.server.ownerToken, subscribeBody(createSubscription("web.push.apple.com", "host")));
  expect(statusAndCode(hostSubscribe)).toEqual({ status: 400, code: "INVALID_INPUT" });
  const hostUnsubscribe = await callRaw(env, "DELETE", "/alerts/push/subscribe", env.server.ownerToken);
  expect(statusAndCode(hostUnsubscribe)).toEqual({ status: 400, code: "INVALID_INPUT" });

  expect(await pushStatusOf(env, phone.deviceId)).toEqual({ subscribed: true, vapidPublicKeyMatches: true, ...NEVER_PUSHED });
  expect(await pushStatusOf(env, laptop.deviceId), "rejected endpoints were not stored").toEqual({ subscribed: false, vapidPublicKeyMatches: false, ...NEVER_PUSHED });
  expect(env.inbox.requests, "subscribing sends nothing").toHaveLength(0);

  env.clock.advance(31 * 24 * 60 * 60 * 1000);
  expect(await pushStatusOf(env, phone.deviceId), "31 days without any push").toMatchObject({ subscribed: true, staleReminderSuggested: true });
});

it("宿主看板（没有设备号）经接口上报：开着算在用；开着但 3 分钟没动过、报不可见都不算", async () => {
  const env = await bootAlertsServer();
  const report = (body: Record<string, unknown>) => callOk(env, "POST", "/alerts/presence", env.server.ownerToken, ReportPresenceOutputSchema, body);

  const using = await report({ visible: true });
  expect(using.pushSuppressed).toBe(true);
  expect(Date.parse(using.suppressUntil ?? "")).toBeGreaterThan(Date.parse(using.serverTime));
  expect(await report({ visible: true, interactedAt: env.clock.offsetIso(-3 * 60_000) })).toMatchObject({ pushSuppressed: false, suppressUntil: null });

  expect((await report({ visible: true })).pushSuppressed).toBe(true);
  expect(await report({ visible: false })).toMatchObject({ pushSuppressed: false, suppressUntil: null });
});

it("测试提醒：201 记 ok；连续失败满 3 次、收到 410 各经 SSE 告警并要求重开；重新订阅后发到新地址；退订后不再发；没订阅、不认识的设备 404", async () => {
  const env = await bootAlertsServer();
  const stream = await openBoardStream(env);
  const { device: phone, sub } = await pairAndSubscribe(env, "Phone", "web.push.apple.com");
  const config = await callOk(env, "GET", "/alerts/push/config", phone.token, GetPushConfigOutputSchema);

  await expectTestPush(env, phone, "ok", 201);
  expect(env.inbox.to(sub.endpoint)).toHaveLength(1);
  expectNeutralTestPush(env, sub, 0, config.vapidPublicKey);
  const afterOk = await pushStatusOf(env, phone.deviceId);
  expect(afterOk).toMatchObject({ subscribed: true, vapidPublicKeyMatches: true, lastPushStatus: "ok", consecutiveFailures: 0, needsReenableAlert: false });
  expect(afterOk.lastSuccessAt).not.toBeNull();

  env.inbox.script(403);
  const from = stream.frames.length;
  await expectTestPush(env, phone, "failed", 403);
  await expectTestPush(env, phone, "failed", 403);
  expect(await pushStatusOf(env, phone.deviceId)).toMatchObject({ consecutiveFailures: 2, needsReenableAlert: false, lastPushStatus: "failed" });
  await expectTestPush(env, phone, "failed", 403);
  expect(await pushStatusOf(env, phone.deviceId)).toMatchObject({ subscribed: true, consecutiveFailures: 3, needsReenableAlert: true, lastPushStatus: "failed" });

  env.inbox.script(410);
  await expectTestPush(env, phone, "expired", 410);
  expect(await pushStatusOf(env, phone.deviceId)).toMatchObject({ subscribed: false, lastPushStatus: "expired", needsReenableAlert: true });
  await waitForEvent(stream, from, PushDeliveryAlertEventSchema, (e) => e.reason === "expired", "push_delivery_alert (expired)");
  expect(eventsAfter(stream, from, PushDeliveryAlertEventSchema), "no warning before the third failure").toEqual([
    expect.objectContaining({ deviceId: phone.deviceId, deviceName: "Phone", reason: "consecutive_failures", consecutiveFailures: 3 }),
    expect.objectContaining({ deviceId: phone.deviceId, deviceName: "Phone", reason: "expired" }),
  ]);
  expect(statusAndCode(await sendTestPush(env, phone, phone.deviceId))).toEqual({ status: 404, code: "PUSH_SUBSCRIPTION_NOT_FOUND" });
  expect(statusAndCode(await sendTestPush(env, phone, "dev:unknown-device"))).toEqual({ status: 404, code: "DEVICE_NOT_FOUND" });

  await expectResubscribeThenDelete(env, phone, config.vapidPublicKey);
});

async function expectResubscribeThenDelete(env: AlertsEnv, phone: PairedDevice, vapidPublicKey: string): Promise<void> {
  const renewed = createSubscription("web.push.apple.com", "phone-renewed");
  env.inbox.script(201);
  await callOk(env, "POST", "/alerts/push/subscribe", phone.token, SubscribePushOutputSchema, subscribeBody(renewed));
  expect(await pushStatusOf(env, phone.deviceId), "re-subscribing clears the re-enable warning").toMatchObject({ subscribed: true, needsReenableAlert: false, consecutiveFailures: 0 });
  await expectTestPush(env, phone, "ok", 201);
  expectNeutralTestPush(env, renewed, 0, vapidPublicKey);

  const removed = await callOk(env, "DELETE", "/alerts/push/subscribe", phone.token, UnsubscribePushOutputSchema);
  expect(removed).toEqual({ deviceId: phone.deviceId, unsubscribed: true });
  expect(await pushStatusOf(env, phone.deviceId)).toMatchObject({ subscribed: false, vapidPublicKeyMatches: false });
  expect(statusAndCode(await sendTestPush(env, phone, phone.deviceId))).toEqual({ status: 404, code: "PUSH_SUBSCRIPTION_NOT_FOUND" });
  expect(env.inbox.to(renewed.endpoint), "nothing more goes to a deleted subscription").toHaveLength(1);
}

it("撤设备（DELETE /devices/{deviceId}）同步清掉它的订阅和在用状态，撤后 AI 提醒只推给还在的手机", async () => {
  const env = await bootAlertsServer();
  const stream = await openBoardStream(env);
  const { device: phone, sub: phoneSub } = await pairAndSubscribe(env, "Phone", "web.push.apple.com", "mobile");
  const { device: tablet, sub: tabletSub } = await pairAndSubscribe(env, "Tablet", "web.push.apple.com", "mobile");
  const using = await callOk(env, "POST", "/alerts/presence", tablet.token, ReportPresenceOutputSchema, { visible: true });
  expect(using.pushSuppressed).toBe(true);

  const revoked = await callOk(env, "DELETE", `/devices/${encodeURIComponent(tablet.deviceId)}`, env.server.ownerToken, RevokeDeviceOutputSchema);
  expect(revoked.deviceId).toBe(tablet.deviceId);
  expect((await listDevices(env)).devices.map((d) => d.id)).toEqual([phone.deviceId]);
  expect(statusAndCode(await sendTestPush(env, phone, tablet.deviceId))).toEqual({ status: 404, code: "DEVICE_NOT_FOUND" });
  const after = await callOk(env, "POST", "/alerts/presence", phone.token, ReportPresenceOutputSchema, { visible: false });
  expect(after.pushSuppressed, "the revoked tablet no longer counts as using the board").toBe(false);

  const from = stream.frames.length;
  await cycleTo(env, LARK, "error");
  await waitForEvent(stream, from, AlertTriggeredEventSchema, (e) => e.items.some((i) => i.agentId === LARK.id), "alert_triggered for the error");
  await vi.waitFor(() => { expect(env.inbox.to(phoneSub.endpoint)).toHaveLength(1); }, SETTLE);
  expect(env.inbox.to(tabletSub.endpoint), "a revoked device gets no push").toHaveLength(0);
});
