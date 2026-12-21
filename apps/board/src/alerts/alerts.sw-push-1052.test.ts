import { AgentIdSchema, QuestionIdSchema } from "@orca-board/contract";
import { expect, it, vi } from "vitest";

// 验收 #1052 标准 1：Service Worker 收推送、点开提醒跳转、角标同步、坏载荷不崩。
// 被测模块 apps/board/src/alerts/service-worker-push.ts，约定导出（测试只按这些名字黑盒调用）：
//   interface AlertWindowClientLike { readonly url: string; focus(): Promise<unknown>; postMessage(message: unknown): void }
//   interface ServiceWorkerPushHost {
//     readonly origin: string;
//     showNotification(title: string, options: { body?; tag?; data?; ... }): Promise<void>;
//     matchWindowClients(): Promise<readonly AlertWindowClientLike[]>;   // 对应 clients.matchAll({ type: "window", includeUncontrolled: true })
//     openWindow(url: string): Promise<unknown>;
//     setAppBadge?(count: number): Promise<void>;                        // 宿主不支持时整个缺省
//     clearAppBadge?(): Promise<void>;
//   }
//   createServiceWorkerPushHandlers(host): {
//     handlePush(payloadText: string | null): Promise<void>;
//     handleNotificationClick(input: { readonly data?: unknown; readonly close?: () => void }): Promise<void>;
//   }
// 推送载荷 JSON（照工单与 packages/contract 的 AlertUnreadCounts）：
//   { title, body, tag, url, kind: "waiting"|"new_reply"|"error", merged, agentId: string|null, questionId: string|null,
//     unreadCounts: { total, waiting, error, newReply } }；角标数取 unreadCounts.total。
// 站内跳转消息：{ type: "orca:navigate-alert", url, agentId, focus, questionId }。
// 坏载荷也必须弹一条兜底提醒（ADR 0016：iPhone 上每条推送都必须弹出来，不能静默推）。
// Service Worker 全局接线（push / notificationclick 事件）见同目录 alerts.sw-wiring-1052.test.ts。

const ORIGIN = "https://board.example";
const AGENT_ID = AgentIdSchema.parse("m1:claude-7f3a");
const QUESTION_ID = QuestionIdSchema.parse("q:askperm0001");
const ALERT_URL = `/?agent=${encodeURIComponent(AGENT_ID)}&focus=waiting&question=${encodeURIComponent(QUESTION_ID)}`;
const WAITING_PAYLOAD = {
  title: "Claude · orca-board",
  body: "等你批准",
  tag: `agent:${AGENT_ID}`,
  url: ALERT_URL,
  kind: "waiting",
  merged: false,
  agentId: AGENT_ID,
  questionId: QUESTION_ID,
  unreadCounts: { total: 3, waiting: 1, error: 1, newReply: 1 },
} as const;
const EXPECTED_TARGET = { origin: ORIGIN, pathname: "/", agent: AGENT_ID, focus: "waiting", question: QUESTION_ID };

const loadPush = () => import("./service-worker-push.ts");

type BadgeMode = "supported" | "missing" | "rejects";

function describeTarget(url: unknown): Record<string, string | null> | null {
  if (typeof url !== "string") return null;
  const parsed = new URL(url, ORIGIN);
  const read = (key: string): string | null => parsed.searchParams.get(key);
  return { origin: parsed.origin, pathname: parsed.pathname, agent: read("agent"), focus: read("focus"), question: read("question") };
}

function pick(value: unknown, ...path: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

function createWindowClient(url: string, order: string[]) {
  return {
    url,
    focus: vi.fn<() => Promise<unknown>>(() => { order.push("focus"); return Promise.resolve(undefined); }),
    postMessage: vi.fn<(message: unknown) => void>(() => { order.push("postMessage"); }),
  };
}

function createPushHost(badge: BadgeMode, clientUrls: readonly string[] = []) {
  const order: string[] = [];
  const clients = clientUrls.map((url) => createWindowClient(url, order));
  const showNotification = vi.fn<(title: string, options: unknown) => Promise<void>>(() => Promise.resolve());
  const badgeResult = (): Promise<void> => (badge === "rejects" ? Promise.reject(new Error("badge failed")) : Promise.resolve());
  const setAppBadge = vi.fn<(count: number) => Promise<void>>(badgeResult);
  const clearAppBadge = vi.fn<() => Promise<void>>(badgeResult);
  const openWindow = vi.fn<(url: string) => Promise<unknown>>(() => { order.push("openWindow"); return Promise.resolve(null); });
  const baseHost = {
    origin: ORIGIN,
    showNotification,
    matchWindowClients: vi.fn(() => { order.push("matchWindowClients"); return Promise.resolve(clients); }),
    openWindow,
  };
  const host = badge === "missing" ? baseHost : { ...baseHost, setAppBadge, clearAppBadge };
  return { host, order, clients, showNotification, openWindow, setAppBadge, clearAppBadge };
}

function createClickInput(order: string[], data: unknown) {
  return { data, close: vi.fn(() => { order.push("close"); }) };
}

it.each([
  { label: "iPhone 主屏幕 PWA（支持角标）", badge: "supported" },
  { label: "桌面浏览器（没有 Badging API）", badge: "missing" },
  { label: "角标接口拒绝", badge: "rejects" },
] as const)("AC1 推送：$label 收到合法载荷，按 tag 弹提醒并带上跳转数据", async ({ badge }) => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost(badge);

  await expect(createServiceWorkerPushHandlers(fake.host).handlePush(JSON.stringify(WAITING_PAYLOAD))).resolves.toBeUndefined();

  expect(fake.showNotification).toHaveBeenCalledTimes(1);
  const [title, options] = fake.showNotification.mock.calls[0] ?? [];
  expect(title).toBe(WAITING_PAYLOAD.title);
  expect(options).toMatchObject({
    body: WAITING_PAYLOAD.body,
    tag: WAITING_PAYLOAD.tag,
    data: { agentId: AGENT_ID, kind: "waiting", questionId: QUESTION_ID },
  });
  expect(describeTarget(pick(options, "data", "url"))).toEqual(EXPECTED_TARGET);
});

it("AC1 推送：按 unreadCounts.total 设角标", async () => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported");

  await createServiceWorkerPushHandlers(fake.host).handlePush(JSON.stringify(WAITING_PAYLOAD));

  expect(fake.setAppBadge).toHaveBeenCalledWith(3);
  expect(fake.clearAppBadge).not.toHaveBeenCalled();
});

it("AC1 推送：总数为 0 时清掉角标，不设 0", async () => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported");
  const payload = { ...WAITING_PAYLOAD, unreadCounts: { total: 0, waiting: 0, error: 0, newReply: 0 } };

  await createServiceWorkerPushHandlers(fake.host).handlePush(JSON.stringify(payload));

  expect(fake.clearAppBadge).toHaveBeenCalledTimes(1);
  expect(fake.setAppBadge).not.toHaveBeenCalled();
});

it("AC1 推送：几个 AI 合成的一条（merged，没有单个 agentId）照样弹出并更新角标", async () => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported");
  const merged = {
    title: "3 个 AI 有新回复", body: "orca-board 2、todo-hub 1", tag: "merged:new_reply", url: "/",
    kind: "new_reply", merged: true, agentId: null, questionId: null,
    unreadCounts: { total: 5, waiting: 1, error: 1, newReply: 3 },
  };

  await createServiceWorkerPushHandlers(fake.host).handlePush(JSON.stringify(merged));

  expect(fake.showNotification).toHaveBeenCalledWith(merged.title, expect.objectContaining({ tag: merged.tag }));
  expect(fake.setAppBadge).toHaveBeenCalledWith(5);
});

it.each([
  { label: "没有载荷（null）", raw: null },
  { label: "空串", raw: "" },
  { label: "损坏的 JSON", raw: "{\"title\": \"Claude" },
  { label: "不是对象的 JSON", raw: "[1,2,3]" },
  { label: "纯数字", raw: "42" },
  { label: "缺 title 等字段", raw: "{\"body\":\"等你批准\"}" },
  { label: "字段类型全错", raw: "{\"title\":5,\"tag\":[],\"unreadCounts\":\"lots\"}" },
])("AC1 推送：坏载荷（$label）不抛错，仍弹一条兜底提醒，角标不写非法数", async ({ raw }) => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported");

  await expect(createServiceWorkerPushHandlers(fake.host).handlePush(raw)).resolves.toBeUndefined();

  expect(fake.showNotification).toHaveBeenCalledTimes(1);
  const [title] = fake.showNotification.mock.calls[0] ?? [];
  expect(typeof title === "string" && title.trim().length > 0).toBe(true);
  expect(fake.setAppBadge.mock.calls.every(([count]) => Number.isInteger(count) && count > 0)).toBe(true);
});

it("AC1 点开：已有同源看板窗口时先关提醒，再聚焦该窗口并发站内跳转消息，不新开窗口", async () => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported", [`${ORIGIN}/`]);
  const click = createClickInput(fake.order, { url: ALERT_URL, agentId: AGENT_ID, kind: "waiting", questionId: QUESTION_ID });

  await createServiceWorkerPushHandlers(fake.host).handleNotificationClick(click);

  expect(fake.order[0]).toBe("close");
  const client = fake.clients[0];
  expect(client?.focus).toHaveBeenCalledTimes(1);
  expect(client?.postMessage).toHaveBeenCalledTimes(1);
  const message = client?.postMessage.mock.calls[0]?.[0];
  expect(message).toMatchObject({ type: "orca:navigate-alert", agentId: AGENT_ID, focus: "waiting", questionId: QUESTION_ID });
  expect(describeTarget(pick(message, "url"))).toEqual(EXPECTED_TARGET);
  expect(fake.openWindow).not.toHaveBeenCalled();
});

it("AC1 点开：没有已打开的看板窗口时冷启动 openWindow 到同源 ?agent=&focus=&question=", async () => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported");
  const click = createClickInput(fake.order, { url: ALERT_URL, agentId: AGENT_ID, kind: "waiting", questionId: QUESTION_ID });

  await createServiceWorkerPushHandlers(fake.host).handleNotificationClick(click);

  expect(fake.order[0]).toBe("close");
  expect(fake.openWindow).toHaveBeenCalledTimes(1);
  expect(describeTarget(fake.openWindow.mock.calls[0]?.[0])).toEqual(EXPECTED_TARGET);
});

it("AC1 点开：只有别的源的窗口时不复用它，照样冷启动打开看板", async () => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported", ["https://other.example/"]);
  const click = createClickInput(fake.order, { url: ALERT_URL, agentId: AGENT_ID, kind: "waiting", questionId: QUESTION_ID });

  await createServiceWorkerPushHandlers(fake.host).handleNotificationClick(click);

  expect(fake.clients[0]?.focus).not.toHaveBeenCalled();
  expect(fake.clients[0]?.postMessage).not.toHaveBeenCalled();
  expect(describeTarget(fake.openWindow.mock.calls[0]?.[0])).toEqual(EXPECTED_TARGET);
});

it.each([
  { label: "外站 https 地址", url: "https://evil.example/?agent=m1:claude-7f3a&focus=waiting" },
  { label: "协议相对的外站地址", url: "//evil.example/phish" },
  { label: "javascript: 伪协议", url: "javascript:alert(1)" },
])("AC1 点开：恶意跳链（$label）被拒，冷启动回退到同源 /", async ({ url }) => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported");

  await createServiceWorkerPushHandlers(fake.host).handleNotificationClick(createClickInput(fake.order, { url }));

  expect(fake.openWindow).toHaveBeenCalledTimes(1);
  expect(new URL(String(fake.openWindow.mock.calls[0]?.[0]), ORIGIN).href).toBe(`${ORIGIN}/`);
});

it("AC1 点开：恶意跳链遇到已打开的看板窗口时只聚焦，发出的任何地址都不含外站", async () => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported", [`${ORIGIN}/`]);

  await createServiceWorkerPushHandlers(fake.host).handleNotificationClick(
    createClickInput(fake.order, { url: "https://evil.example/?agent=m1:claude-7f3a&focus=waiting" }),
  );

  expect(fake.clients[0]?.focus).toHaveBeenCalledTimes(1);
  const sent = JSON.stringify([fake.clients[0]?.postMessage.mock.calls, fake.openWindow.mock.calls]);
  expect(sent).not.toContain("evil.example");
});

it.each([
  { label: "data 缺省", data: undefined },
  { label: "data 不是对象", data: "garbage" },
  { label: "data 里没有 url", data: { agentId: AGENT_ID } },
])("AC1 点开：$label 时不抛错，关掉提醒后回退打开同源 /", async ({ data }) => {
  const { createServiceWorkerPushHandlers } = await loadPush();
  const fake = createPushHost("supported");
  const click = createClickInput(fake.order, data);

  await expect(createServiceWorkerPushHandlers(fake.host).handleNotificationClick(click)).resolves.toBeUndefined();

  expect(click.close).toHaveBeenCalledTimes(1);
  expect(new URL(String(fake.openWindow.mock.calls[0]?.[0]), ORIGIN).href).toBe(`${ORIGIN}/`);
});
