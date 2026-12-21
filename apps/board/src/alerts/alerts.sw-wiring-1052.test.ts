import { AgentIdSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";

// 验收 #1052 标准 1：apps/board/src/pairing/shell/service-worker.ts 在真实 Service Worker 全局里接上 push 与 notificationclick。
// 做法：在测试进程里模拟一个 ServiceWorkerGlobalScope（self.registration / self.clients / self.navigator / addEventListener），
// 重新加载 service-worker.ts，拿到它挂上的事件处理，再派发假的 push / notificationclick 事件。
// 约定（浏览器原生接口，不依赖内部写法）：
//   push：读 event.data（PushMessageData | null，.text() / .json()），用 event.waitUntil 包住，调 self.registration.showNotification，
//         角标走 self.navigator.setAppBadge / clearAppBadge；
//   notificationclick：event.notification.close()，读 event.notification.data，
//         self.clients.matchAll({ type: "window", includeUncontrolled: true })，有同源窗口就 focus() + postMessage，否则 self.clients.openWindow(url)。
// 离线外壳的 install / activate / fetch 三个事件处理必须照旧挂着（零回退）。

const ORIGIN = "https://board.example";
const AGENT_ID = AgentIdSchema.parse("m1:claude-7f3a");
const ALERT_URL = `/?agent=${encodeURIComponent(AGENT_ID)}&focus=new_reply`;
const PAYLOAD = {
  title: "Claude · orca-board", body: "有新回复", tag: `agent:${AGENT_ID}`, url: ALERT_URL,
  kind: "new_reply", merged: false, agentId: AGENT_ID, questionId: null,
  unreadCounts: { total: 2, waiting: 0, error: 0, newReply: 2 },
} as const;

type Listener = (event: Event) => void;

afterEach(() => {
  vi.unstubAllGlobals();
});

function createWindowClient(url: string) {
  return {
    url,
    focus: vi.fn<() => Promise<unknown>>(() => Promise.resolve(undefined)),
    postMessage: vi.fn<(message: unknown) => void>(),
  };
}

async function bootServiceWorkerScope(clientUrls: readonly string[] = []) {
  const listeners = new Map<string, Listener>();
  const windowClients = clientUrls.map(createWindowClient);
  const fakes = {
    showNotification: vi.fn<(title: string, options: unknown) => Promise<void>>(() => Promise.resolve()),
    setAppBadge: vi.fn<(count: number) => Promise<void>>(() => Promise.resolve()),
    clearAppBadge: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    matchAll: vi.fn<(options: unknown) => Promise<readonly ReturnType<typeof createWindowClient>[]>>(() => Promise.resolve(windowClients)),
    openWindow: vi.fn<(url: string) => Promise<unknown>>(() => Promise.resolve(null)),
  };
  vi.stubGlobal("ServiceWorkerGlobalScope", {});
  vi.stubGlobal("location", { origin: ORIGIN, pathname: "/sw.js" });
  vi.stubGlobal("caches", {});
  vi.stubGlobal("skipWaiting", () => Promise.resolve());
  vi.stubGlobal("clients", { claim: () => Promise.resolve(), matchAll: fakes.matchAll, openWindow: fakes.openWindow });
  vi.stubGlobal("registration", { showNotification: fakes.showNotification });
  vi.stubGlobal("navigator", { setAppBadge: fakes.setAppBadge, clearAppBadge: fakes.clearAppBadge });
  vi.stubGlobal("addEventListener", (type: string, listener: Listener) => { listeners.set(type, listener); });
  vi.resetModules();
  await import("../pairing/shell/service-worker.ts");
  return { listeners, windowClients, ...fakes };
}

async function dispatchExtendable(listeners: ReadonlyMap<string, Listener>, type: string, extra: object): Promise<void> {
  const listener = listeners.get(type);
  if (listener === undefined) throw new Error(`service worker did not listen for "${type}"`);
  const pending: Promise<unknown>[] = [];
  const event = Object.assign(new Event(type), extra, { waitUntil: (task: Promise<unknown>) => { pending.push(task); } });
  listener(event);
  expect(pending.length).toBeGreaterThan(0);
  await Promise.all(pending);
}

function createClickEvent(data: unknown) {
  return { notification: { data, tag: PAYLOAD.tag, close: vi.fn() }, action: "" };
}

function readField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function readTarget(url: unknown): Record<string, string | null> | null {
  if (typeof url !== "string") return null;
  const parsed = new URL(url, ORIGIN);
  return { origin: parsed.origin, pathname: parsed.pathname, agent: parsed.searchParams.get("agent"), focus: parsed.searchParams.get("focus") };
}

const EXPECTED_TARGET = { origin: ORIGIN, pathname: "/", agent: AGENT_ID, focus: "new_reply" };

it("AC1 接线：Service Worker 照旧挂 install / activate / fetch，并新挂 push 与 notificationclick", async () => {
  const sw = await bootServiceWorkerScope();

  expect([...sw.listeners.keys()]).toEqual(expect.arrayContaining(["install", "activate", "fetch", "push", "notificationclick"]));
});

it("AC1 接线：push 事件经 waitUntil 调 registration.showNotification，并按总数设角标", async () => {
  const sw = await bootServiceWorkerScope();
  const data = { text: () => JSON.stringify(PAYLOAD), json: () => PAYLOAD };

  await dispatchExtendable(sw.listeners, "push", { data });

  expect(sw.showNotification).toHaveBeenCalledWith(PAYLOAD.title, expect.objectContaining({ body: PAYLOAD.body, tag: PAYLOAD.tag }));
  expect(sw.setAppBadge).toHaveBeenCalledWith(2);
});

it("AC1 接线：push 事件没有载荷（event.data 为 null）时不抛错，仍弹兜底提醒", async () => {
  const sw = await bootServiceWorkerScope();

  await dispatchExtendable(sw.listeners, "push", { data: null });

  expect(sw.showNotification).toHaveBeenCalledTimes(1);
});

it("AC1 接线：notificationclick 没有已打开窗口时关提醒、按 window 类型查窗口，再 openWindow 冷启动", async () => {
  const sw = await bootServiceWorkerScope();
  const click = createClickEvent({ url: ALERT_URL, agentId: AGENT_ID, kind: "new_reply", questionId: null });

  await dispatchExtendable(sw.listeners, "notificationclick", click);

  expect(click.notification.close).toHaveBeenCalledTimes(1);
  expect(sw.matchAll).toHaveBeenCalledWith(expect.objectContaining({ type: "window", includeUncontrolled: true }));
  expect(sw.openWindow).toHaveBeenCalledTimes(1);
  expect(readTarget(sw.openWindow.mock.calls[0]?.[0])).toEqual(EXPECTED_TARGET);
});

it("AC1 接线：notificationclick 遇到同源已打开窗口时聚焦并发站内跳转消息", async () => {
  const sw = await bootServiceWorkerScope([`${ORIGIN}/`]);
  const click = createClickEvent({ url: ALERT_URL, agentId: AGENT_ID, kind: "new_reply", questionId: null });

  await dispatchExtendable(sw.listeners, "notificationclick", click);

  const client = sw.windowClients[0];
  expect(client?.focus).toHaveBeenCalledTimes(1);
  const message = client?.postMessage.mock.calls[0]?.[0];
  expect(message).toMatchObject({ type: "orca:navigate-alert", agentId: AGENT_ID, focus: "new_reply", questionId: null });
  expect(readTarget(readField(message, "url"))).toEqual(EXPECTED_TARGET);
  expect(sw.openWindow).not.toHaveBeenCalled();
});

it("AC1 接线：notificationclick 带外站跳链时冷启动回退到同源 /", async () => {
  const sw = await bootServiceWorkerScope();

  await dispatchExtendable(sw.listeners, "notificationclick", createClickEvent({ url: "https://evil.example/" }));

  expect(new URL(String(sw.openWindow.mock.calls[0]?.[0]), ORIGIN).href).toBe(`${ORIGIN}/`);
});
