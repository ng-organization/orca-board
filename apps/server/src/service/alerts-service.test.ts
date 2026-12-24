// 提醒服务的接线：看板事件 → 规则引擎 → 看板 SSE 与手机推送，加上订阅、在用看板、换钥、停服。
// 存储、登录服务、事件总线都用真的（内存库），看板用内存桩，推送出口用假推送服务；规则窗长用默认值，走假时钟。
// 「没推」的断言一律跟在一条应当推到的后面看完整清单：两条走同一条异步路径，先发的若误推会排在前面。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentIdSchema, DeviceIdSchema, type DeviceId, type PushDeliveryAlertEvent, type Segment5BoardEvent } from "@orca-board/contract";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createVapidKeyStore } from "../adapters/vapid-key-store.ts";
import { createBrowserKeys, createFakePushService, pairPushDevice } from "../testing/web-push-test-fixture.ts";
import { agentEntry, setupAlertClock } from "./alert-rule-engine-test-fixture.ts";
import { createAlertsService, type AlertsServiceOptions, type StartServerAlertsOptions } from "./alerts-service.ts";
import { createAuthService } from "./auth-service.ts";
import { createMemoryBoard } from "./board-service-memory-test-fixture.ts";
import { createBoardEventBus } from "./event-bus.ts";

setupAlertClock();

const PHONE = DeviceIdSchema.parse("dev:test-phone");
const LAPTOP = DeviceIdSchema.parse("dev:test-laptop");
const DAY_MS = 24 * 60 * 60 * 1000;
/** 默认窗长下，最慢的 waiting（稳住 3 秒 + 合并 3 秒）也已发出。 */
const SETTLED_MS = 6_000;

interface StartOptions {
  readonly env?: AlertsServiceOptions["env"];
  readonly scanLines?: NonNullable<StartServerAlertsOptions["privacy"]>["scanLines"];
}

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-alerts-service-"));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "private.toml"), "# empty\n", "utf8");
  return dir;
}

interface RecordedLogEntry { readonly event: string; readonly fields: Readonly<Record<string, unknown>> }

function startAlerts({ env, scanLines = () => Promise.resolve({ kind: "clean" }) }: StartOptions = {}) {
  const dataDir = makeDataDir();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const warnings: string[] = [];
  const logs: RecordedLogEntry[] = [];
  const record = (event: string, fields: Readonly<Record<string, unknown>> = {}): void => { logs.push({ event, fields }); };
  const logger = { ...createNoopLogger(), operation: record, info: record, warn: (e: string, f: Readonly<Record<string, unknown>> = {}) => { warnings.push(e); record(e, f); } };
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 50, retentionMaxHours: 24 });
  const board = createMemoryBoard();
  const push = createFakePushService(201);
  const service = createAlertsService({
    dataDir, ...(env !== undefined ? { env } : {}), store, authService, boardService: board.service, eventBus, logger,
    alerts: { pushFetch: push.fetch, privacy: { privateConfigPath: join(dataDir, "private.toml"), scanLines } },
  });
  const stream = collectBoardAlerts(eventBus.subscribe(undefined, { getSnapshotProjects: () => [], getLiveAgents: () => [] }));
  onTestFinished(async () => { service.close(); eventBus.closeAllSubscribers(); await stream.ended; store.close(); });
  return {
    service, store, authService, board, push, warnings, logs, alerted: stream.alerted, deliveryAlerts: stream.deliveryAlerts,
    /** 配对一台设备并登记订阅，返回推送地址。 */
    subscribe: (deviceId: DeviceId, clientKind: "mobile" | "desktop" = "mobile", label = "first"): string => {
      if (store.getDevice(deviceId) === null) pairPushDevice(store, deviceId);
      const endpoint = `https://web.push.apple.com/${deviceId.slice(4)}-${label}`;
      service.subscribePush(deviceId, { endpoint, keys: createBrowserKeys(), clientKind });
      return endpoint;
    },
  };
}

interface BoardAlerts {
  /** 每条提醒一项：`类型:说到的 AI`，合并的几个 AI 按编号排。 */
  readonly alerted: readonly string[];
  readonly deliveryAlerts: readonly PushDeliveryAlertEvent[];
  readonly ended: Promise<void>;
}

/** 一直读看板事件流到它关掉，记下提醒和推送失效告警。 */
function collectBoardAlerts(events: AsyncIterable<Segment5BoardEvent>): BoardAlerts {
  const alerted: string[] = [];
  const deliveryAlerts: PushDeliveryAlertEvent[] = [];
  const read = async (): Promise<void> => {
    for await (const event of events) {
      if (event.kind === "alert_triggered") alerted.push(`${event.severity}:${event.items.map((item) => item.agentId).sort().join(",")}`);
      if (event.kind === "push_delivery_alert") deliveryAlerts.push(event);
    }
  };
  return { alerted, deliveryAlerts, ended: read() };
}

/** 等推送清单正好是 `expected`（每条的地址和紧急程度：新回复 normal，其余 high）。 */
async function expectPushes(push: ReturnType<typeof createFakePushService>, expected: readonly (readonly [string, "normal" | "high"])[]): Promise<void> {
  await vi.waitFor(() => {
    expect(push.requests.map(({ url, init }) => [url, new Headers(init.headers).get("urgency")])).toEqual(expected);
  });
}

it("钥匙来自环境变量时拒绝换钥", () => {
  const { publicKey, privateKey } = createVapidKeyStore({ dataDir: makeDataDir() }).load();
  const { service } = startAlerts({ env: { ORCA_VAPID_PUBLIC_KEY: publicKey, ORCA_VAPID_PRIVATE_KEY: privateKey } });
  expect(() => service.rotateVapid()).toThrow(expect.objectContaining({ name: "AlertsServiceError", code: "INVALID_INPUT", field: "vapid" }));
  expect(service.getPushConfig().vapidPublicKey).toBe(publicKey);
});

it("没订阅过的设备退订不报错，返回 unsubscribed: false", () => {
  expect(startAlerts().service.unsubscribePush(PHONE)).toEqual({ deviceId: PHONE, unsubscribed: false });
});

it("交办人看过以后，同一个 AI 再出错会重新提醒", async () => {
  const { board, alerted } = startAlerts();
  board.reconcile([agentEntry("m1:t1", "working")]);
  board.upsert(agentEntry("m1:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(alerted).toEqual(["error:m1:t1"]);

  board.service.markAgentRead(AgentIdSchema.parse("m1:t1"));
  board.upsert(agentEntry("m1:t1", "working"));
  board.upsert(agentEntry("m1:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(alerted).toEqual(["error:m1:t1", "error:m1:t1"]);
});

it("远端 AI 断线重连后状态没变不提醒；断线期间变了、重连时已出错，提醒一次", async () => {
  const { board, alerted } = startAlerts();
  board.reconcile([agentEntry("m2:t1", "waiting:approval", { unreachable: true })], ["m1", "m2"]);
  board.upsert(agentEntry("m2:t1", "waiting:approval"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(alerted).toEqual([]);

  board.upsert(agentEntry("m2:t1", "working", { unreachable: true }));
  board.upsert(agentEntry("m2:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(alerted).toEqual(["error:m2:t1"]);
});

it("后台跑起来以后才连上的机器：里面早就在等你、出错的 AI 不提醒，之后才出错的照常提醒并推手机", async () => {
  const { board, push, alerted, subscribe } = startAlerts();
  const phone = subscribe(PHONE);
  board.reconcile([]);
  board.upsert(agentEntry("m3:t1", "waiting:approval"));
  board.upsert(agentEntry("m3:t2", "error"));
  board.upsert(agentEntry("m3:t3", "working"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(alerted).toEqual([]);

  board.upsert(agentEntry("m3:t3", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(alerted).toEqual(["error:m3:t3"]);
  await expectPushes(push, [[phone, "high"]]);
});

it.each(["removed", "terminal_finished"] as const)("AI 出错还没稳住，终端就没了（%s）：不提醒", async (how) => {
  const { board, alerted } = startAlerts();
  const failed = agentEntry("m1:t1", "error");
  board.reconcile([]);
  board.upsert(failed);
  await vi.advanceTimersByTimeAsync(500);
  board.remove(failed.agent.id, how);
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(alerted).toEqual([]);
});

it("两个 AI 同时出错：看板一条合并提醒，手机只推一条", async () => {
  const { board, push, alerted, subscribe } = startAlerts();
  const phone = subscribe(PHONE);
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error"));
  board.upsert(agentEntry("m1:t2", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(alerted).toEqual(["error:m1:t1,m1:t2"]);

  board.upsert(agentEntry("m1:t3", "new_reply"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await expectPushes(push, [[phone, "high"], [phone, "normal"]]);
});

it("新回复还没看，同一个 AI 又等你批准：照样再提醒、再推一次", async () => {
  const { board, push, alerted, subscribe } = startAlerts();
  const phone = subscribe(PHONE);
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "new_reply"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await expectPushes(push, [[phone, "normal"]]);
  board.upsert(agentEntry("m1:t1", "waiting:approval"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await expectPushes(push, [[phone, "normal"], [phone, "high"]]);
  expect(alerted).toEqual(["new_reply:m1:t1", "waiting:m1:t1"]);
});

it("AI 提醒推手机失败要记账：前两次只计数，满 3 次要求重开并向看板告警，订阅还在", async () => {
  const { service, store, board, push, deliveryAlerts, subscribe } = startAlerts();
  subscribe(PHONE);
  push.script(403);
  board.reconcile([]);
  const failNext = async (agentId: string, failures: number): Promise<void> => {
    board.upsert(agentEntry(agentId, "error"));
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    await vi.waitFor(() => { expect(store.getPushSubscription(PHONE)).toMatchObject({ subscribed: true, lastPushStatus: "failed", lastHttpStatus: 403, consecutiveFailures: failures }); });
  };
  await failNext("m1:t1", 1);
  await failNext("m1:t2", 2);
  expect(service.getDevicePushStatus(PHONE).needsReenableAlert).toBe(false);
  expect(deliveryAlerts).toEqual([]);
  await failNext("m1:t3", 3);
  expect(service.getDevicePushStatus(PHONE).needsReenableAlert).toBe(true);
  await vi.waitFor(() => { expect(deliveryAlerts).toEqual([expect.objectContaining({ deviceId: PHONE, reason: "consecutive_failures", consecutiveFailures: 3 })]); });
});

it("有人在用看板时提醒照上看板、不推手机，测试提醒不受影响；报不可见、3 分钟没动过都算没在用；宿主看板也算；从不推电脑", async () => {
  const { service, board, push, alerted, subscribe } = startAlerts();
  const phone = subscribe(PHONE);
  subscribe(LAPTOP, "desktop");
  board.reconcile([]);
  const settle = async (agentId: string, state: "error" | "new_reply"): Promise<void> => {
    board.upsert(agentEntry(agentId, state));
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
  };

  const using = service.reportPresence(LAPTOP, { visible: true });
  expect(using.pushSuppressed).toBe(true);
  expect(Date.parse(using.suppressUntil ?? "")).toBeGreaterThan(Date.parse(using.serverTime));
  await settle("m1:t1", "error");
  expect(service.reportPresence(LAPTOP, { visible: false })).toMatchObject({ pushSuppressed: false, suppressUntil: null });
  await settle("m1:t2", "new_reply");
  await expectPushes(push, [[phone, "normal"]]);

  const untouched = new Date(Date.now() - 3 * 60_000).toISOString();
  expect(service.reportPresence(LAPTOP, { visible: true, interactedAt: untouched }).pushSuppressed).toBe(false);
  await settle("m1:t3", "error");
  await expectPushes(push, [[phone, "normal"], [phone, "high"]]);

  expect(service.reportPresence(null, { visible: true }).pushSuppressed).toBe(true);
  await settle("m1:t4", "error");
  expect(await service.sendTestPush({ deviceId: PHONE })).toMatchObject({ status: "ok", httpStatus: 201 });
  expect(service.reportPresence(null, { visible: false }).pushSuppressed).toBe(false);
  await settle("m1:t5", "new_reply");
  await expectPushes(push, [[phone, "normal"], [phone, "high"], [phone, "high"], [phone, "normal"]]);
  expect(alerted).toEqual(["error:m1:t1", "new_reply:m1:t2", "error:m1:t3", "error:m1:t4", "new_reply:m1:t5"]);
});

it("30 天没有成功推送才提示重开；推成功一次从那时重新算", async () => {
  const { service, subscribe } = startAlerts();
  subscribe(PHONE);
  const suggested = (): boolean => service.getDevicePushStatus(PHONE).staleReminderSuggested;
  const later = (days: number): void => { vi.setSystemTime(Date.now() + days * DAY_MS); };
  expect(suggested()).toBe(false);
  later(31); expect(suggested()).toBe(true);
  await service.sendTestPush({ deviceId: PHONE });
  expect(suggested()).toBe(false);
  later(29); expect(suggested()).toBe(false);
  later(2); expect(suggested()).toBe(true);
});

it("撤设备后库里不再有它的订阅，别的设备的还在", () => {
  const { authService, store, subscribe } = startAlerts();
  subscribe(PHONE);
  const kept = subscribe(LAPTOP);
  expect(authService.revokeDevice(PHONE)).toMatchObject({ ok: true });
  expect(store.getPushSubscription(PHONE)).toBeNull();
  expect(store.listPushSubscriptions().map((sub) => sub.endpoint)).toEqual([kept]);
});

it("私人词还没扫完就换了钥：不往作废的旧订阅推；重新登记以后的提醒照推，只推到新地址", async () => {
  let scans = 0;
  let finishScan = (): void => undefined;
  const scanned = new Promise<{ readonly kind: "clean" }>((resolve) => { finishScan = () => { resolve({ kind: "clean" }); }; });
  const { service, board, push, subscribe } = startAlerts({ scanLines: () => { scans += 1; return scanned; } });
  subscribe(PHONE);
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await vi.waitFor(() => { expect(scans, "project name and AI name are both being scanned").toBe(2); });

  service.rotateVapid();
  finishScan();
  await vi.advanceTimersByTimeAsync(0);
  expect(push.requests).toEqual([]);

  const renewed = subscribe(PHONE, "mobile", "renewed");
  board.upsert(agentEntry("m1:t2", "error"));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  await expectPushes(push, [[renewed, "high"]]);
});

it("停服打断 503 的重试等待：调用方收到报错，不再发、不留计时器、不写回执", async () => {
  const { service, store, push, subscribe } = startAlerts();
  subscribe(PHONE);
  push.script(503);
  const sending = expect(service.sendTestPush({ deviceId: PHONE })).rejects.toThrow("alerts_service_closed");
  await vi.advanceTimersByTimeAsync(0);
  expect(push.requests).toHaveLength(1);

  service.close();
  await sending;
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(push.requests).toHaveLength(1);
  expect(store.getPushSubscription(PHONE)).toMatchObject({ lastPushAt: null, lastPushStatus: null, consecutiveFailures: 0 });
});

it("往看板发提醒时出错不崩，记 alerts_sse_emit_failed 警告", async () => {
  const { board, store, warnings, alerted } = startAlerts();
  board.reconcile([]);
  board.upsert(agentEntry("m1:t1", "error"));
  vi.spyOn(store, "getEventRetentionBounds").mockImplementation(() => { throw new Error("database is locked"); });
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  expect(warnings).toContain("alerts_sse_emit_failed");
  expect(alerted).toEqual([]);
});

const PHONE_TWO = DeviceIdSchema.parse("dev:test-phone-two");

it("发提醒记 alerts_web_push_sent：覆盖三种 AI 单条与多 AI 合成（agentId 为 null）、种类和发到几台，标题正文与名字一个字都不记", async () => {
  const { board, push, logs, subscribe } = startAlerts();
  const p1 = subscribe(PHONE, "mobile", "p1");
  const p2 = subscribe(PHONE_TWO, "mobile", "p2");
  subscribe(LAPTOP, "desktop", "desk");
  board.reconcile([]);

  board.upsert(agentEntry("m1:claude1", "waiting:answer", { provider: "claude_code", name: "秘密总控名不入日志" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  board.upsert(agentEntry("m1:codex2", "waiting:approval", { provider: "codex", name: "秘密迁移名不入日志", activity: "exec_command: pnpm db:migrate" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  board.upsert(agentEntry("m1:agy3", "new_reply", { provider: "agy", name: "秘密配色名不入日志", activity: "PLANNER_RESPONSE" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);
  board.upsert(agentEntry("m1:claude4", "error", { provider: "claude_code", name: "秘密甲名不入日志" }));
  board.upsert(agentEntry("m1:codex5", "error", { provider: "codex", name: "秘密乙名不入日志" }));
  await vi.advanceTimersByTimeAsync(SETTLED_MS);

  await expectPushes(push, [[p1, "high"], [p2, "high"], [p1, "high"], [p2, "high"], [p1, "normal"], [p2, "normal"], [p1, "high"], [p2, "high"]]);
  const sentLogs = logs.filter((entry) => entry.event === "alerts_web_push_sent");
  expect(sentLogs, "四次推送各记一行 alerts_web_push_sent").toHaveLength(4);
  expect(sentLogs.map((e) => ({ severity: e.fields["severity"], merged: e.fields["merged"], agentId: e.fields["agentId"] }))).toEqual([
    { severity: "waiting", merged: false, agentId: "m1:claude1" }, { severity: "waiting", merged: false, agentId: "m1:codex2" },
    { severity: "new_reply", merged: false, agentId: "m1:agy3" }, { severity: "error", merged: true, agentId: null },
  ]);
  for (const entry of sentLogs) {
    expect(Object.values(entry.fields), "记录发到几台手机（2 台）").toContain(2);
    const raw = JSON.stringify(entry.fields);
    for (const forbidden of ["title", "body", "orca-board", "秘密", "exec_command", "PLANNER_RESPONSE", "等你", "出错", "回复"]) {
      expect(raw, `日志不得含标题正文或名字片段: ${forbidden}`).not.toContain(forbidden);
    }
  }
});
