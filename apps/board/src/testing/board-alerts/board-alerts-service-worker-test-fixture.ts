// 提醒测试共用：假 Service Worker 宿主，只有这一份。存着弹出的提醒、开着的窗口、打开的地址和角标，测试查这些结果。
// `scope` 是 Service Worker 全局里推送用得到的那几样（接线测试把它挂到全局上）；`host` 是同一份状态按推送模块要的样子给出来。
import type { AlertDisplayOptions, AlertWindowClientLike, ServiceWorkerPushHost } from "../../alerts/service-worker-push.ts";

export const BOARD_ORIGIN = "https://board.example";

interface FakeWindowClient extends AlertWindowClientLike {
  readonly messages: readonly unknown[];
  isFocused(): boolean;
}

export interface FakeServiceWorkerOptions {
  /** 已经打开的窗口的地址。 */
  readonly windowUrls?: readonly string[];
  readonly badge?: "supported" | "missing" | "rejects";
  readonly focusFails?: boolean;
}

function createWindowClient(url: string, log: string[], focusFails: boolean): FakeWindowClient {
  const messages: unknown[] = [];
  let focused = false;
  return {
    url, messages, isFocused: () => focused,
    focus: () => {
      log.push("focus");
      if (focusFails) return Promise.reject(new DOMException("not allowed to focus", "InvalidAccessError"));
      focused = true;
      return Promise.resolve();
    },
    postMessage: (message) => { log.push("postMessage"); messages.push(message); },
  };
}

export interface FakeServiceWorker {
  /** 点开提醒时的动作先后：focus、postMessage、openWindow。 */
  readonly log: string[];
  readonly alerts: readonly { readonly title: string; readonly options: AlertDisplayOptions }[];
  readonly openedUrls: readonly string[];
  readonly badgeCalls: readonly (number | "clear")[];
  readonly windows: readonly FakeWindowClient[];
  readonly scope: object;
  readonly host: ServiceWorkerPushHost;
}

export function createFakeServiceWorker(options: FakeServiceWorkerOptions = {}): FakeServiceWorker {
  const log: string[] = [];
  const alerts: { readonly title: string; readonly options: AlertDisplayOptions }[] = [];
  const openedUrls: string[] = [];
  const badgeCalls: (number | "clear")[] = [];
  const windows = (options.windowUrls ?? []).map((url) => createWindowClient(url, log, options.focusFails === true));
  const badge = options.badge ?? "supported";
  const callBadge = (call: number | "clear"): Promise<void> => {
    badgeCalls.push(call);
    return badge === "rejects" ? Promise.reject(new Error("badge failed")) : Promise.resolve();
  };
  const scope = {
    location: { origin: BOARD_ORIGIN, pathname: "/sw.js" },
    registration: {
      showNotification: (title: string, display: AlertDisplayOptions): Promise<void> => {
        alerts.push({ title, options: display });
        return Promise.resolve();
      },
    },
    clients: {
      claim: () => Promise.resolve(),
      // 照浏览器：这些窗口还没归这个 Service Worker 管，不带 includeUncontrolled 就查不到。
      matchAll: (query?: { readonly type?: string; readonly includeUncontrolled?: boolean }): Promise<readonly FakeWindowClient[]> =>
        Promise.resolve(query?.includeUncontrolled === true && (query.type ?? "window") === "window" ? windows : []),
      openWindow: (url: string): Promise<null> => { log.push("openWindow"); openedUrls.push(url); return Promise.resolve(null); },
    },
    navigator: badge === "missing" ? {} : { setAppBadge: (count: number) => callBadge(count), clearAppBadge: () => callBadge("clear") },
  };
  const host: ServiceWorkerPushHost = {
    origin: BOARD_ORIGIN,
    showNotification: scope.registration.showNotification,
    matchWindowClients: () => scope.clients.matchAll({ type: "window", includeUncontrolled: true }),
    openWindow: scope.clients.openWindow,
    ...scope.navigator,
  };
  return { log, alerts, openedUrls, badgeCalls, windows, scope, host };
}

/** 一个提醒地址落到哪：按看板的源解开，读出跳转参数。 */
export function alertTarget(url: string): Readonly<Record<"origin" | "pathname" | "agent" | "focus" | "question", string | null>> {
  const { origin, pathname, searchParams } = new URL(url, BOARD_ORIGIN);
  return { origin, pathname, agent: searchParams.get("agent"), focus: searchParams.get("focus"), question: searchParams.get("question") };
}
