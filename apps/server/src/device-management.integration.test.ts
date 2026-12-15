// #571 验收预写（#428-2 后台：设备列表、撤设备当场断连接、最后使用时间），第 1–5 条。
// 只测外面看得到的行为：HTTP 返回的状态码、错误码、载荷、SSE 连接断开与保持、后续鉴权 401。
import type { DeviceSummary } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import {
  bootServer,
  createClock,
  issueHookToken,
  issueRoleToken,
  runPairingCleanups,
  statusAndCode,
} from "./device-pairing-test-fixture.ts";
import {
  STREAM_AGENT_ID,
  STREAM_TERMINAL_ID,
  SseProbe,
  bootStreamTestServer,
  deviceApi,
  listDevices,
  listDevicesOk,
  pairNamedDevice,
  revokeDevice,
  revokeDeviceOk,
  runDeviceRevokeCleanups,
} from "./device-revoke-test-fixture.ts";
import type { RunningServer } from "./index.ts";

const TEN_MINUTES_MS = 600_000;
const LAST_USED_TOLERANCE_MS = 60_000;
const REVOKE_DISCONNECT_LIMIT_MS = 1_000;
const EVENTS_PATH = "/events";
const CONV_STREAM_PATH = `/agents/${encodeURIComponent(STREAM_AGENT_ID)}/conversation/events`;
const SCREEN_STREAM_PATH = `/terminals/${encodeURIComponent(STREAM_TERMINAL_ID)}/screen/stream`;

afterEach(async () => {
  await runDeviceRevokeCleanups();
  await runPairingCleanups();
});

function findDeviceById(devices: readonly DeviceSummary[], deviceId: string): DeviceSummary | undefined {
  return devices.find((item) => item.id === deviceId);
}

interface DeviceStreamTriplet {
  readonly events: SseProbe;
  readonly conversation: SseProbe;
  readonly terminal: SseProbe;
}

async function openAllThreeStreams(baseUrl: string, token: string): Promise<DeviceStreamTriplet> {
  const events = new SseProbe(baseUrl, EVENTS_PATH, token);
  const conversation = new SseProbe(baseUrl, CONV_STREAM_PATH, token);
  const terminal = new SseProbe(baseUrl, SCREEN_STREAM_PATH, token);
  await Promise.all([
    events.waitFor(() => events.status === 200 && events.rawText.includes('"snapshot"'), 2_000, "events snapshot"),
    conversation.waitFor(() => conversation.status === 200 && conversation.firstChunkAt !== null, 2_000, "conv connected"),
    terminal.waitFor(() => terminal.status === 200 && terminal.rawText.includes('"init"'), 2_000, "screen init"),
  ]);
  return { events, conversation, terminal };
}

async function assertRevokedTokenRejectedEverywhere(
  server: RunningServer,
  revokedToken: string,
  otherDeviceId: string,
): Promise<void> {
  const checks: ReadonlyArray<Promise<{ readonly status: number; readonly text: string }>> = [
    deviceApi(server, "GET", "/agents", { token: revokedToken }),
    listDevices(server, revokedToken),
    deviceApi(server, "POST", "/pairing", { token: revokedToken, body: {} }),
    revokeDevice(server, otherDeviceId, revokedToken),
    deviceApi(server, "GET", EVENTS_PATH, { token: revokedToken }),
    deviceApi(server, "GET", CONV_STREAM_PATH, { token: revokedToken }),
    deviceApi(server, "GET", SCREEN_STREAM_PATH, { token: revokedToken }),
  ];
  const results = await Promise.all(checks);
  expect(results.map((r) => statusAndCode(r))).toEqual(
    results.map(() => ({ status: 401, code: "UNAUTHORIZED" })),
  );
}

it("第 1 条：devices.list 返回每台没撤的设备和 serverTime；用设备凭证调 currentDeviceId 是它自己，用交办人凭证文件调是 null", async () => {
  const clock = createClock();
  const server = await bootServer(clock);

  const empty = await listDevicesOk(server, server.ownerToken);
  expect(empty).toEqual({ serverTime: clock.now().toISOString(), currentDeviceId: null, devices: [] });

  const devA = await pairNamedDevice(server, clock, "Phone Alpha");
  clock.advance(5_000);
  const devB = await pairNamedDevice(server, clock, "Tablet Beta");

  const fromOwner = await listDevicesOk(server, server.ownerToken);
  expect(fromOwner.serverTime).toBe(clock.now().toISOString());
  expect(fromOwner.currentDeviceId).toBeNull();
  expect(fromOwner.devices).toHaveLength(2);
  expect(findDeviceById(fromOwner.devices, devA.device.id)).toMatchObject({
    id: devA.device.id, name: "Phone Alpha", pairedAt: devA.device.pairedAt,
  });
  expect(findDeviceById(fromOwner.devices, devB.device.id)).toMatchObject({
    id: devB.device.id, name: "Tablet Beta", pairedAt: devB.device.pairedAt,
  });

  const fromA = await listDevicesOk(server, devA.token);
  expect(fromA.currentDeviceId).toBe(devA.device.id);
  expect(fromA.devices.map((d) => d.id).sort()).toEqual([devA.device.id, devB.device.id].sort());

  const fromB = await listDevicesOk(server, devB.token);
  expect(fromB.currentDeviceId).toBe(devB.device.id);

  // 已配对设备也能撤另一台设备，撤后列表中不再出现已撤设备
  const revoked = await revokeDeviceOk(server, devA.device.id, devB.token);
  expect(revoked).toEqual({ deviceId: devA.device.id, revokedAt: clock.now().toISOString() });

  const afterRevokeOwner = await listDevicesOk(server, server.ownerToken);
  expect(afterRevokeOwner.currentDeviceId).toBeNull();
  expect(afterRevokeOwner.devices.map((d) => d.id)).toEqual([devB.device.id]);

  const afterRevokeB = await listDevicesOk(server, devB.token);
  expect(afterRevokeB.currentDeviceId).toBe(devB.device.id);
  expect(afterRevokeB.devices.map((d) => d.id)).toEqual([devB.device.id]);
});

it("第 2 条：设备调接口和建订阅连接后，列表里它的最后使用时间跟那次调用相差不超过 60 秒，未使用的设备不变", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const devA = await pairNamedDevice(server, clock, "Active Phone");
  const devB = await pairNamedDevice(server, clock, "Idle Backup");

  clock.advance(TEN_MINUTES_MS);
  const apiCallMs = clock.now().getTime();
  const agentsRes = await deviceApi(server, "GET", "/agents", { token: devA.token });
  expect(agentsRes.status, agentsRes.text).toBe(200);

  const afterApi = await listDevicesOk(server, server.ownerToken);
  const listedA1 = findDeviceById(afterApi.devices, devA.device.id);
  const listedB1 = findDeviceById(afterApi.devices, devB.device.id);
  expect(listedA1).toBeDefined();
  expect(listedB1).toBeDefined();
  const lastUsedMs1 = Date.parse(listedA1?.lastUsedAt ?? "");
  expect(lastUsedMs1).toBeLessThanOrEqual(apiCallMs);
  expect(Math.abs(lastUsedMs1 - apiCallMs)).toBeLessThanOrEqual(LAST_USED_TOLERANCE_MS);
  expect(listedB1?.lastUsedAt).toBe(devB.device.pairedAt);

  clock.advance(TEN_MINUTES_MS);
  const sseOpenMs = clock.now().getTime();
  const probe = new SseProbe(server.baseUrl, EVENTS_PATH, devA.token);
  await probe.waitFor(() => probe.status === 200 && probe.rawText.includes('"snapshot"'), 2_000, "devA events snapshot");
  probe.close();

  const afterSse = await listDevicesOk(server, server.ownerToken);
  const listedA2 = findDeviceById(afterSse.devices, devA.device.id);
  const listedB2 = findDeviceById(afterSse.devices, devB.device.id);
  const lastUsedMs2 = Date.parse(listedA2?.lastUsedAt ?? "");
  expect(lastUsedMs2).toBeLessThanOrEqual(sseOpenMs);
  expect(Math.abs(lastUsedMs2 - sseOpenMs)).toBeLessThanOrEqual(LAST_USED_TOLERANCE_MS);
  expect(listedB2?.lastUsedAt).toBe(devB.device.pairedAt);
});

it("第 3 条：撤设备甲，甲开着的事件流、对话订阅、终端画面 1 秒内都断开，之后甲调任何要凭证接口回 401；乙的连接不断且照常收新事件与调接口", async () => {
  const clock = createClock();
  const env = await bootStreamTestServer(clock);
  const devA = await pairNamedDevice(env.server, clock, "Revoked Phone");
  const devB = await pairNamedDevice(env.server, clock, "Kept Laptop");

  const streamsA = await openAllThreeStreams(env.server.baseUrl, devA.token);
  const streamsB = await openAllThreeStreams(env.server.baseUrl, devB.token);
  await env.waitForConversationTailReady(2_000);
  await env.appendConversationReply("before-revoke-marker");
  await Promise.all([
    streamsA.conversation.waitFor(() => streamsA.conversation.rawText.includes("before-revoke-marker"), 2_000, "A conv initial"),
    streamsB.conversation.waitFor(() => streamsB.conversation.rawText.includes("before-revoke-marker"), 2_000, "B conv initial"),
  ]);

  const revokeStart = performance.now();
  const revoked = await revokeDeviceOk(env.server, devA.device.id, env.server.ownerToken);
  expect(revoked.deviceId).toBe(devA.device.id);

  await Promise.all([
    streamsA.events.waitFor(() => streamsA.events.ended, REVOKE_DISCONNECT_LIMIT_MS, "A events disconnect"),
    streamsA.conversation.waitFor(() => streamsA.conversation.ended, REVOKE_DISCONNECT_LIMIT_MS, "A conv disconnect"),
    streamsA.terminal.waitFor(() => streamsA.terminal.ended, REVOKE_DISCONNECT_LIMIT_MS, "A screen disconnect"),
  ]);
  for (const probe of [streamsA.events, streamsA.conversation, streamsA.terminal]) {
    expect(probe.ended).toBe(true);
    expect((probe.endedAt ?? Number.POSITIVE_INFINITY) - revokeStart).toBeLessThan(REVOKE_DISCONNECT_LIMIT_MS);
  }

  await assertRevokedTokenRejectedEverywhere(env.server, devA.token, devB.device.id);

  await env.emitBoardChange("after-revoke-board-event");
  await env.appendConversationReply("after-revoke-conv-reply");
  const screenMarker = "after-revoke-screen-line\r\n";
  env.pushTerminalScreen(screenMarker);
  const encodedScreenMarker = Buffer.from(screenMarker, "utf8").toString("base64");

  await Promise.all([
    streamsB.events.waitFor(() => streamsB.events.rawText.includes("after-revoke-board-event"), 2_000, "B events live"),
    streamsB.conversation.waitFor(() => streamsB.conversation.rawText.includes("after-revoke-conv-reply"), 2_000, "B conv live"),
    streamsB.terminal.waitFor(() => streamsB.terminal.rawText.includes(encodedScreenMarker), 2_000, "B screen live"),
  ]);
  expect([streamsB.events.ended, streamsB.conversation.ended, streamsB.terminal.ended]).toEqual([false, false, false]);

  const agentsB = await deviceApi(env.server, "GET", "/agents", { token: devB.token });
  expect(agentsB.status, agentsB.text).toBe(200);
  const listB = await listDevicesOk(env.server, devB.token);
  expect(listB.devices.map((d) => d.id)).toEqual([devB.device.id]);
});

it("第 4 条：撤不存在的设备和已撤过的设备都回 404 DEVICE_NOT_FOUND", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const missingId = "dev:000000000000000000000000";

  expect(statusAndCode(await revokeDevice(server, missingId, server.ownerToken))).toEqual({
    status: 404, code: "DEVICE_NOT_FOUND",
  });

  const devA = await pairNamedDevice(server, clock, "One-Time Phone");
  const first = await revokeDeviceOk(server, devA.device.id, server.ownerToken);
  expect(first.deviceId).toBe(devA.device.id);

  expect(statusAndCode(await revokeDevice(server, devA.device.id, server.ownerToken))).toEqual({
    status: 404, code: "DEVICE_NOT_FOUND",
  });
});

it("第 5 条：不带凭证、带无效凭证、带 AI 角色凭证（role、hook）调 devices.list 和 devices.revoke 都被拒", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const devA = await pairNamedDevice(server, clock, "Protected Phone");
  const roleToken = issueRoleToken(server);
  const hookToken = issueHookToken(server);
  const bogusToken = `orca_${"0".repeat(43)}`;

  expect(statusAndCode(await listDevices(server, undefined))).toEqual({ status: 401, code: "UNAUTHORIZED" });
  expect(statusAndCode(await listDevices(server, bogusToken))).toEqual({ status: 401, code: "UNAUTHORIZED" });
  expect(statusAndCode(await listDevices(server, roleToken))).toEqual({ status: 403, code: "FORBIDDEN" });
  expect(statusAndCode(await listDevices(server, hookToken))).toEqual({ status: 403, code: "FORBIDDEN" });

  expect(statusAndCode(await revokeDevice(server, devA.device.id, undefined))).toEqual({ status: 401, code: "UNAUTHORIZED" });
  expect(statusAndCode(await revokeDevice(server, devA.device.id, bogusToken))).toEqual({ status: 401, code: "UNAUTHORIZED" });
  expect(statusAndCode(await revokeDevice(server, devA.device.id, roleToken))).toEqual({ status: 403, code: "FORBIDDEN" });
  expect(statusAndCode(await revokeDevice(server, devA.device.id, hookToken))).toEqual({ status: 403, code: "FORBIDDEN" });

  // 被拒后设备仍在且凭证继续有效
  const stillListed = await listDevicesOk(server, server.ownerToken);
  expect(stillListed.devices.map((d) => d.id)).toEqual([devA.device.id]);
  expect((await deviceApi(server, "GET", "/agents", { token: devA.token })).status).toBe(200);
});
