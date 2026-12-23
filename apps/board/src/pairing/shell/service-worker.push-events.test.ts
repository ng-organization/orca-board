import { AgentIdSchema } from "@orca-board/contract";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  BOARD_ORIGIN, alertTarget, createFakeServiceWorker, type FakeServiceWorkerOptions,
} from "../../testing/board-alerts/board-alerts-service-worker-test-fixture.ts";

// service-worker.ts 在 Service Worker 全局里有没有接上推送和点开提醒。规则本身（坏载荷、外站地址等各种情况）见 alerts/service-worker-push.test.ts。
// 模块一加载就往全局上挂事件，所以每条测试先摆好假全局，再重新加载一遍。

const AGENT_ID = AgentIdSchema.parse("m1:claude-7f3a");
const ALERT_URL = `/?agent=${encodeURIComponent(AGENT_ID)}&focus=new_reply`;
const ALERT_TARGET = { origin: BOARD_ORIGIN, pathname: "/", agent: AGENT_ID, focus: "new_reply", question: null };
const PAYLOAD = {
  title: "Claude · 看板重构", body: "答完了一轮", tag: `agent:${AGENT_ID}`, url: ALERT_URL,
  kind: "new_reply", merged: false, agentId: AGENT_ID, questionId: null,
  unreadCounts: { total: 2, waiting: 0, error: 0, newReply: 2 },
};

type Listener = (event: Event) => void;

async function bootServiceWorker(options?: FakeServiceWorkerOptions) {
  const sw = createFakeServiceWorker(options);
  const listeners = new Map<string, Listener>();
  const globals = {
    ...sw.scope, ServiceWorkerGlobalScope: {}, caches: {}, skipWaiting: () => Promise.resolve(),
    addEventListener: (type: string, listener: Listener) => { listeners.set(type, listener); },
  };
  for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  vi.resetModules();
  await import("./service-worker.ts");

  /** 派发一个事件，等它交给 waitUntil 的事做完；没交给 waitUntil 的话浏览器会提前停掉 Service Worker，这里直接报错。 */
  const dispatch = async (type: string, fields: object): Promise<void> => {
    const pending: Promise<unknown>[] = [];
    const event = Object.assign(new Event(type), fields, { waitUntil: (task: Promise<unknown>) => { pending.push(task); } });
    listeners.get(type)?.(event);
    if (pending.length === 0) throw new Error(`nothing was handed to waitUntil for "${type}"`);
    await Promise.all(pending);
  };
  const click = (): Promise<void> => dispatch("notificationclick", {
    notification: { data: { url: ALERT_URL, agentId: AGENT_ID, kind: "new_reply", questionId: null }, close: () => { sw.log.push("close"); } },
  });
  return { ...sw, listeners, dispatch, click };
}

it("离线外壳的 install / activate / fetch 照旧挂着，push 与 notificationclick 也挂上", async () => {
  const sw = await bootServiceWorker();

  expect([...sw.listeners.keys()]).toEqual(expect.arrayContaining(["install", "activate", "fetch", "push", "notificationclick"]));
});

it("push 事件：弹出提醒，并按未处理总数设角标", async () => {
  const sw = await bootServiceWorker();

  await sw.dispatch("push", { data: { text: () => JSON.stringify(PAYLOAD) } });

  expect(sw.alerts).toMatchObject([{ title: PAYLOAD.title, options: { body: PAYLOAD.body, tag: PAYLOAD.tag } }]);
  expect(sw.badgeCalls).toEqual([2]);
});

it.each([
  { label: "没有载荷", data: null },
  { label: "载荷读取时抛错", data: { text: () => { throw new TypeError("cannot decode push data"); } } },
])("push 事件$label：不抛错，仍弹一条兜底提醒", async ({ data }) => {
  const sw = await bootServiceWorker();

  await sw.dispatch("push", { data });

  expect(sw.alerts).toHaveLength(1);
});

it("notificationclick 事件，没有打开的窗口：关掉提醒，新开看板窗口去那个 AI", async () => {
  const sw = await bootServiceWorker();

  await sw.click();

  expect(sw.log).toEqual(["close", "openWindow"]);
  expect(sw.openedUrls.map(alertTarget)).toEqual([ALERT_TARGET]);
});

it("notificationclick 事件，看板已经开着：查得到这个窗口，聚焦它并发站内跳转消息，不新开", async () => {
  const sw = await bootServiceWorker({ windowUrls: [`${BOARD_ORIGIN}/`] });

  await sw.click();

  expect(sw.log).toEqual(["close", "focus", "postMessage"]);
  expect(sw.windows[0]?.messages).toMatchObject([{ type: "orca:navigate-alert", agentId: AGENT_ID, focus: "new_reply", questionId: null }]);
});
