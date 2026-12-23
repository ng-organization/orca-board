// #988 验收测试（父工单 #84，第 4 段提醒：接口清单与推送订阅存储）。
// 本文件管标准 1（推送地址白名单）、标准 2（alerts 接口清单、OpenAPI 文档、设备摘要 push 字段、看板 SSE 三个非落库事件）
// 与标准 4 的前置（目录词表登记 alerts）。只经 @orca-board/contract 公开入口与仓库里的文件测外面看得到的行为。
// isAllowedPushEndpointUrl、PushEndpointUrlSchema、contract.alerts 在工人动手前还不存在，按名字在运行时取，不写死类型。
// 命令行生成 `alerts rotate-vapid` 的测试在 apps/cli/src/api-definition/generator.alerts-988.test.ts（packages/* 不许引用 apps/*）；
// 标准 2 的 check:openapi / check:i18n / check:glossary 与标准 4 的整仓 `pnpm run check` 在判单时整条跑。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import * as contractExports from "../index.ts";
import {
  DeviceSummarySchema,
  ListDevicesOutputSchema,
  ProcedureAccessSchema,
  ProcedureCliSchema,
  Segment5BoardEventSchema,
  baseContract,
  computeContractVersion,
  listContractProcedures,
  parseJson,
  shouldApplySegment5BoardEvent,
} from "../index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

type LooseFn = (...args: unknown[]) => unknown;

function isLooseFn(value: unknown): value is LooseFn {
  return typeof value === "function";
}

// 测试运行器可能把模块导出做成 getter，所以用 Reflect.get 取值，不读属性描述符。
function readExport(name: string): unknown {
  const value: unknown = Reflect.get(contractExports, name);
  return value;
}

function exportedFn(name: string): LooseFn {
  const value = readExport(name);
  if (!isLooseFn(value)) throw new Error(`@orca-board/contract 没有导出函数 ${name}`);
  return value;
}

function exportedSchema(name: string): z.ZodType {
  const value = readExport(name);
  if (!(value instanceof z.ZodType)) throw new Error(`@orca-board/contract 没有导出 Zod Schema ${name}`);
  return value;
}

function readField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const field: unknown = Reflect.get(value, key);
  return field;
}

// ---------- 标准 1：推送地址白名单 ----------

const ALLOWED_ENDPOINTS = [
  "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a",
  "https://sub.push.apple.com/QGuYw2m0vB7xVqS1Lm9b",
  "https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH",
  "https://android.googleapis.com/gcm/send/dQw4w9WgXcQ:APA91bH",
  "https://updates.push.services.mozilla.com/wpush/v2/gAAAAABk",
  "https://foo.push.services.mozilla.com/wpush/v2/gAAAAABk",
  "https://wns2.notify.windows.com/w/AAQAAADkzZz",
] as const;

const REJECTED_ENDPOINTS = [
  "http://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a",
  "https://localhost/push/abc",
  "https://127.0.0.1/push/abc",
  "https://169.254.169.254/latest/meta-data",
  "https://my-host.ts.net/push/abc",
  "https://evil.com/web.push.apple.com",
  "https://web.push.apple.com.evil.com/QGuYw2m0vB7xVqS1Lm9a",
  "https://web.push.apple.com:8443/QGuYw2m0vB7xVqS1Lm9a",
  "https://user:pass@web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a",
] as const;

function judgeEndpoints(urls: readonly string[]): readonly { url: string; fn: unknown; schema: boolean }[] {
  const isAllowed = exportedFn("isAllowedPushEndpointUrl");
  const schema = exportedSchema("PushEndpointUrlSchema");
  return urls.map((url) => ({ url, fn: isAllowed(url), schema: schema.safeParse(url).success }));
}

it("标准1：isAllowedPushEndpointUrl 与 PushEndpointUrlSchema 接受 Apple、Google、Mozilla、Windows 推送服务地址", () => {
  expect(judgeEndpoints(ALLOWED_ENDPOINTS)).toEqual(ALLOWED_ENDPOINTS.map((url) => ({ url, fn: true, schema: true })));
});

it("标准1：拒收 http、localhost、IP、ts.net、路径里冒充、后缀冒充、非 443 端口、带账号密码的地址（防 SSRF）", () => {
  expect(judgeEndpoints(REJECTED_ENDPOINTS)).toEqual(REJECTED_ENDPOINTS.map((url) => ({ url, fn: false, schema: false })));
});

// ---------- 标准 2：alerts 接口清单 ----------

const EXPECTED_ALERTS_ROUTES: Readonly<Record<string, readonly [string, string]>> = {
  "alerts.getPushConfig": ["GET", "/alerts/push/config"],
  "alerts.reportPresence": ["POST", "/alerts/presence"],
  "alerts.rotateVapid": ["POST", "/alerts/push/rotate-vapid"],
  "alerts.sendTestPush": ["POST", "/alerts/push/test"],
  "alerts.subscribePush": ["POST", "/alerts/push/subscribe"],
  "alerts.unsubscribePush": ["DELETE", "/alerts/push/subscribe"],
};
const OWNER_ONLY_ACCESS = { auth: "bearer", allowedIdentities: ["owner"] };

function alertsEntries(): ReturnType<typeof listContractProcedures> {
  return listContractProcedures(baseContract).filter((entry) => entry.keyPath.startsWith("alerts."));
}

function alertsEntry(keyPath: string): ReturnType<typeof listContractProcedures>[number] {
  const entry = alertsEntries().find((e) => e.keyPath === keyPath);
  if (entry === undefined) throw new Error(`contract 里没有 ${keyPath}`);
  return entry;
}

it("标准2：contract.alerts 恰好六个接口，方法与路径照单，且全部只许交办人（owner）用 bearer 调", () => {
  const actual = Object.fromEntries(
    alertsEntries().map((entry) => {
      const def = entry.procedure["~orpc"];
      const meta: unknown = def.meta;
      return [entry.keyPath, { route: [def.route.method, def.route.path], access: ProcedureAccessSchema.parse(readField(meta, "access")) }];
    }),
  );
  const expected = Object.fromEntries(
    Object.entries(EXPECTED_ALERTS_ROUTES).map(([keyPath, route]) => [keyPath, { route: [...route], access: OWNER_ONLY_ACCESS }]),
  );
  expect(actual).toEqual(expected);
});

it("标准2：alerts.rotateVapid 配 exposeToAiCli: false、exposeToOwnerCli: true", () => {
  const meta: unknown = alertsEntry("alerts.rotateVapid").procedure["~orpc"].meta;
  expect(ProcedureCliSchema.parse(readField(meta, "cli"))).toEqual({ exposeToAiCli: false, exposeToOwnerCli: true });
});

it("标准2：alerts.sendTestPush 的错误含 DEVICE_NOT_FOUND 与 PUSH_SUBSCRIPTION_NOT_FOUND（都是 404）", () => {
  const errorMap: unknown = alertsEntry("alerts.sendTestPush").procedure["~orpc"].errorMap;
  expect({
    device: readField(readField(errorMap, "DEVICE_NOT_FOUND"), "status"),
    subscription: readField(readField(errorMap, "PUSH_SUBSCRIPTION_NOT_FOUND"), "status"),
  }).toEqual({ device: 404, subscription: 404 });
});

// 假值按真实订阅的形状拼：p256dh 是 65 字节未压缩 P-256 公钥（首字节 0x04）、auth 是 16 字节，base64url 无填充且末位规范。
const P256DH_KEY = `BA${"orca988".repeat(12)}A`;
const AUTH_SECRET = `${"auth988".repeat(3)}w`;

it("标准2：alerts.subscribePush 的输入用同一白名单校验 endpoint，白名单外的地址拒收", () => {
  const inputSchema: unknown = alertsEntry("alerts.subscribePush").procedure["~orpc"].inputSchema;
  if (!(inputSchema instanceof z.ZodType)) throw new Error("alerts.subscribePush 没有 Zod 输入 Schema");
  const keys = { p256dh: P256DH_KEY, auth: AUTH_SECRET };
  expect({
    apple: inputSchema.safeParse({ endpoint: ALLOWED_ENDPOINTS[0], keys, clientKind: "mobile" }).success,
    noClientKind: inputSchema.safeParse({ endpoint: ALLOWED_ENDPOINTS[2], keys }).success,
    evil: inputSchema.safeParse({ endpoint: "https://evil.com/web.push.apple.com", keys }).success,
    metadata: inputSchema.safeParse({ endpoint: "https://169.254.169.254/latest/meta-data", keys }).success,
  }).toEqual({ apple: true, noClientKind: true, evil: false, metadata: false });
});

// ---------- 标准 2：OpenAPI 文档与 contract 一致 ----------

const OpenApiDocSchema = z.object({
  info: z.object({ version: z.string() }),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const OpenApiOperationSchema = z.object({
  operationId: z.string(),
  "x-orca-access": z.unknown(),
  "x-orca-cli": z.unknown(),
});

it("标准2：docs/reference/openapi.json 按当前 contract 重新生成，含六个 alerts 接口且方法、路径、鉴权与 contract 一致", () => {
  const doc = parseJson(readFileSync(resolve(REPO_ROOT, "docs/reference/openapi.json"), "utf8"), OpenApiDocSchema);
  const operations: Record<string, unknown> = {};
  for (const [path, methods] of Object.entries(doc.paths)) {
    for (const [method, raw] of Object.entries(methods)) {
      const op = OpenApiOperationSchema.safeParse(raw);
      if (op.success && op.data.operationId.startsWith("alerts.")) {
        operations[op.data.operationId] = { route: [method.toUpperCase(), path], access: op.data["x-orca-access"] };
      }
    }
  }
  const expected = Object.fromEntries(
    Object.entries(EXPECTED_ALERTS_ROUTES).map(([keyPath, route]) => [keyPath, { route: [...route], access: OWNER_ONLY_ACCESS }]),
  );
  expect({ version: doc.info.version, operations }).toEqual({ version: computeContractVersion(baseContract), operations: expected });
});

// ---------- 标准 2：设备摘要的 push 字段 ----------

const BASE_DEVICE = {
  id: "dev:0194b8c2a1f04e7a",
  name: "Kitchen Phone",
  pairedAt: "2026-12-20T09:00:00.000Z",
  lastUsedAt: "2026-12-20T10:00:00.000Z",
};
const PUSH_OK = {
  subscribed: true,
  vapidPublicKeyMatches: true,
  lastPushStatus: "ok",
  lastPushAt: "2026-12-20T10:00:00.000Z",
  lastSuccessAt: "2026-12-20T10:00:00.000Z",
  consecutiveFailures: 0,
  needsReenableAlert: false,
  staleReminderSuggested: false,
};
const PUSH_EXPIRED = {
  ...PUSH_OK,
  subscribed: false,
  lastPushStatus: "expired",
  lastPushAt: "2026-12-20T11:00:00.000Z",
  consecutiveFailures: 1,
  needsReenableAlert: true,
};
const PUSH_NEVER = {
  ...PUSH_OK,
  subscribed: false,
  vapidPublicKeyMatches: false,
  lastPushStatus: null,
  lastPushAt: null,
  lastSuccessAt: null,
};

it("标准2：DeviceSummarySchema 不带 push 照旧通过；带完整 push（成功、过期、从没推过）通过并原样保留", () => {
  expect(DeviceSummarySchema.safeParse(BASE_DEVICE).success).toBe(true);
  for (const push of [PUSH_OK, PUSH_EXPIRED, PUSH_NEVER]) {
    const parsed = DeviceSummarySchema.safeParse({ ...BASE_DEVICE, push });
    expect({ ok: parsed.success, push: readField(parsed.data, "push") }).toMatchObject({ ok: true, push });
  }
  const listed = ListDevicesOutputSchema.safeParse({
    serverTime: "2026-12-20T12:00:00.000Z",
    currentDeviceId: null,
    devices: [{ ...BASE_DEVICE, push: PUSH_EXPIRED }],
  });
  expect(listed.success).toBe(true);
});

it("标准2：DeviceSummarySchema 的 push 结构严格：缺字段、多字段、状态取值之外、负数或小数的失败次数、坏时间都拒收", () => {
  const missingField = Object.fromEntries(Object.entries(PUSH_OK).filter(([key]) => key !== "needsReenableAlert"));
  const badPushes = [
    missingField,
    { ...PUSH_OK, extra: true },
    { ...PUSH_OK, lastPushStatus: "bogus" },
    { ...PUSH_OK, consecutiveFailures: -1 },
    { ...PUSH_OK, consecutiveFailures: 1.5 },
    { ...PUSH_OK, lastPushAt: "not-a-time" },
    { ...PUSH_OK, subscribed: "yes" },
  ];
  expect(badPushes.map((push) => DeviceSummarySchema.safeParse({ ...BASE_DEVICE, push }).success)).toEqual(badPushes.map(() => false));
});

// ---------- 标准 2：看板 SSE 的三个非落库事件 ----------

const SERVER_TIME = "2026-12-20T10:00:00.000Z";
const VAPID_PUBLIC_KEY = P256DH_KEY;

function alertItem(terminal: string): Record<string, unknown> {
  return {
    agentId: `m1:${terminal}`,
    agentName: "Claude",
    provider: "claude_code",
    projectId: "local:m1:0123456789abcdef",
    projectName: "orca-board",
    status: "waiting",
    waitingKind: "approval",
    questionId: `q:${terminal}abcdef12`,
  };
}

const ALERT_TRIGGERED = {
  kind: "alert_triggered",
  seq: 5,
  serverTime: SERVER_TIME,
  tag: "m1:t1",
  severity: "waiting",
  waitingKind: "approval",
  merged: false,
  agentCount: 1,
  items: [alertItem("t1")],
  unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
};
const ALERT_TRIGGERED_MERGED = {
  ...ALERT_TRIGGERED,
  tag: "m1:t2",
  merged: true,
  agentCount: 2,
  items: [alertItem("t1"), alertItem("t2")],
  unreadCounts: { total: 2, waiting: 2, error: 0, newReply: 0 },
};
const VAPID_ROTATED = { kind: "vapid_rotated", seq: 5, serverTime: SERVER_TIME, vapidPublicKey: VAPID_PUBLIC_KEY };
const PUSH_DELIVERY_ALERT = {
  kind: "push_delivery_alert",
  seq: 5,
  serverTime: SERVER_TIME,
  deviceId: "dev:0194b8c2a1f04e7a",
  deviceName: "Kitchen Phone",
  reason: "consecutive_failures",
  consecutiveFailures: 3,
};
const NEW_EVENTS = [ALERT_TRIGGERED, ALERT_TRIGGERED_MERGED, VAPID_ROTATED, PUSH_DELIVERY_ALERT];

it("标准2：Segment5BoardEventSchema 解析 alert_triggered（单个与合并）、vapid_rotated、push_delivery_alert（连续失败与过期）", () => {
  const samples = [...NEW_EVENTS, { ...PUSH_DELIVERY_ALERT, reason: "expired", consecutiveFailures: 1 }];
  expect(samples.map((event) => ({ kind: event.kind, ok: Segment5BoardEventSchema.safeParse(event).success }))).toEqual(
    samples.map((event) => ({ kind: event.kind, ok: true })),
  );
});

it("标准2：三个新事件照单校验取值：severity、reason 取值之外，agentCount 小于 1，merged 不是布尔都拒收", () => {
  const bad = [
    { ...ALERT_TRIGGERED, severity: "bogus" },
    { ...ALERT_TRIGGERED, agentCount: 0 },
    { ...ALERT_TRIGGERED, merged: "no" },
    { ...PUSH_DELIVERY_ALERT, reason: "bogus" },
    { ...PUSH_DELIVERY_ALERT, consecutiveFailures: -1 },
    { kind: "vapid_rotated", seq: 5, serverTime: SERVER_TIME },
  ];
  expect(bad.map((event) => Segment5BoardEventSchema.safeParse(event).success)).toEqual(bad.map(() => false));
});

it("标准2：shouldApplySegment5BoardEvent 按非落库序号规则处理三个新事件：等于已应用序号才应用，不推进 durable seq", () => {
  for (const sample of NEW_EVENTS) {
    const at = (seq: number): ReturnType<typeof Segment5BoardEventSchema.parse> => Segment5BoardEventSchema.parse({ ...sample, seq });
    expect({
      kind: sample.kind,
      same: shouldApplySegment5BoardEvent(at(5), 5),
      older: shouldApplySegment5BoardEvent(at(4), 5),
      newer: shouldApplySegment5BoardEvent(at(6), 5),
      noBase: shouldApplySegment5BoardEvent(at(5), null),
    }).toEqual({
      kind: sample.kind,
      same: { apply: true, nextDurableSeq: 5, resync: false },
      older: { apply: false, nextDurableSeq: 5, resync: false },
      newer: { apply: false, nextDurableSeq: 5, resync: true },
      noBase: { apply: false, nextDurableSeq: null, resync: true },
    });
  }
});

// ---------- 标准 4 前置：目录词表登记 alerts ----------

it("标准4：目录词表登记 alerts（对应 GLOSSARY.md 的「提醒」），接口清单源码放在 packages/contract/src/alerts/", () => {
  const vocabulary = readFileSync(resolve(REPO_ROOT, "tools/layout/vocabulary.ts"), "utf8");
  expect(vocabulary).toMatch(/\{\s*name:\s*"alerts",\s*glossaryTerm:\s*"提醒",/u);
  const alertsDir = resolve(REPO_ROOT, "packages/contract/src/alerts");
  const sources = existsSync(alertsDir) ? readdirSync(alertsDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")) : [];
  expect(sources.length).toBeGreaterThan(0);
});
