// 提醒测试共用：把整个看板（BoardApp）跑起来，并可跟真实 service-worker.ts 共用同一份 CacheStorage 与消息通道。
import { ListQuestionsOutputSchema, type ConversationEvent, type PendingQuestion, type Segment5BoardEvent } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { act, cleanup, render } from "@testing-library/react";
import type { userEvent } from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, onTestFinished, vi } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore, type CredentialStore, type LocationHistoryLike } from "../../pairing/shell/auth.ts";
import { writeTokenToIndexedDb } from "../../pairing/shell/indexed-db-credentials.ts";
import { startBoardServiceWorkerRegistration } from "../../pairing/shell/register-service-worker.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";
import {
  deviceEnvironmentFor, flushCrossThreadMessages, installFakePushEnvironment, setDocumentVisibility,
  type DeviceKind, type FakePushEnvironment, type ServiceWorkerMessageForward,
} from "./board-alerts-browser-test-fixture.ts";
import { SERVER_TIME, resetEventSeq } from "./board-alerts-data-test-fixture.ts";
import { API_ORIGIN, type AlertsFakeServer } from "./board-alerts-server-test-fixture.ts";
import {
  BOARD_ORIGIN, bootConnectedServiceWorker, createFakeCacheStorage, createFakeIndexedDb, shownNavigateUrl,
  type BootedServiceWorker, type FakeIndexedDb, type FakeServiceWorkerOptions,
} from "./board-alerts-service-worker-test-fixture.ts";

export const IPHONE_VIEWPORT = { width: 390, height: 844 } as const;
export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;

export function setViewport(width: number, height: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const fn: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof fn !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(fn, api, [{ width, height }]);
}

function setWindowOriginUrl(url: string): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const fn: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setURL") : undefined;
  if (typeof fn !== "function") throw new Error("happy-dom setURL API missing");
  Reflect.apply(fn, api, [url]);
}

/** 每个测试前后：事件号从头数、地址和浏览器存储清空、视口复原。 */
export function resetBoardBetweenTests(): void {
  const resetPage = (): void => {
    setWindowOriginUrl(`${BOARD_ORIGIN}/`);
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    setDocumentVisibility("visible", false);
  };
  beforeEach(() => { resetEventSeq(); resetPage(); });
  afterEach(() => { cleanup(); resetPage(); setViewport(1024, 768); });
}

type UserSession = ReturnType<typeof userEvent.setup>;

/** 照 iphone-pitfalls 第 7 条：用触摸指针点按，不用 click() 冒充手指。 */
export async function tap(user: UserSession, target: Element): Promise<void> {
  await user.pointer({ keys: "[TouchA]", target });
}

class FailableStream {
  private readonly queue = new QueueStream<Segment5BoardEvent>();
  private rejectPending: ((err: Error) => void) | null = null;

  push(event: Segment5BoardEvent): void { this.queue.push(event); }
  fail(err: Error): void {
    const reject = this.rejectPending;
    this.rejectPending = null;
    this.queue.close();
    reject?.(err);
  }
  toIterable(signal: AbortSignal): AsyncIterable<Segment5BoardEvent> {
    const inner = this.queue.toIterable(signal)[Symbol.asyncIterator]();
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Segment5BoardEvent>>((resolve, reject) => {
          this.rejectPending = reject;
          inner.next().then(resolve, reject);
        }),
      }),
    };
  }
}

export class BoardEventFeed {
  private current: FailableStream | null = null;
  private readonly pending: Segment5BoardEvent[];
  private rejecting = false;
  connectCount = 0;

  constructor(snapshot: Segment5BoardEvent | null = null) {
    this.pending = snapshot !== null ? [snapshot] : [];
  }
  push(event: Segment5BoardEvent): void {
    if (this.current === null) this.pending.push(event);
    else this.current.push(event);
  }
  /** 当前这条事件流按指定错误断开一次（如 401），后续新流仍可重连。 */
  failCurrent(err: Error): void {
    this.current?.fail(err);
    this.current = null;
  }
  /** 当前流断网，之后的重连都失败，直到 restore()。 */
  dropNetwork(): void {
    this.rejecting = true;
    this.failCurrent(new TypeError("Failed to fetch"));
  }
  restore(): void { this.rejecting = false; }

  toAdapter(): EventStreamAdapter {
    return {
      subscribeEvents: (...args) => {
        if (this.rejecting) return Promise.reject(new TypeError("Failed to fetch"));
        this.connectCount += 1;
        const stream = new FailableStream();
        for (const event of this.pending.splice(0)) stream.push(event);
        this.current = stream;
        return Promise.resolve(stream.toIterable(args[1].signal));
      },
    };
  }
}

function idleLocation(): LocationHistoryLike {
  return { location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } };
}

async function createSeededIndexedDbCredentialStore(indexedDb: FakeIndexedDb, token = "tok-owner"): Promise<CredentialStore> {
  const written = await writeTokenToIndexedDb(indexedDb, token);
  if (!written.ok) throw new Error(`failed to seed FakeIndexedDb credential: ${written.reason}`);
  return createBrowserCredentialStore({ storage: createMemoryStorage(), indexedDb });
}

export interface RenderedAlertsBoard {
  readonly feed: BoardEventFeed;
  readonly credentialStore: CredentialStore;
  readonly unmount: () => void;
}

export function renderAlertsBoard(options: {
  readonly server: AlertsFakeServer; readonly device: DeviceKind; readonly snapshot: Segment5BoardEvent | null;
  readonly locale?: Locale; readonly locationHistory?: LocationHistoryLike; readonly credentialStore?: CredentialStore; readonly baseUrl?: string;
}): RenderedAlertsBoard {
  const viewport = options.device === "desktop" ? DESKTOP_VIEWPORT : IPHONE_VIEWPORT;
  setViewport(viewport.width, viewport.height);
  const credentialStore = options.credentialStore ?? (() => {
    const fallback = createBrowserCredentialStore(createMemoryStorage());
    fallback.write("tok-owner");
    return fallback;
  })();
  vi.stubGlobal("fetch", options.server.fetch);
  const stopSwRegistration = startBoardServiceWorkerRegistration();
  onTestFinished(() => { stopSwRegistration(); });
  const feed = new BoardEventFeed(options.snapshot);
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  const baseUrl = options.baseUrl ?? API_ORIGIN;
  const apiBundle = createBoardApiClient({ baseUrl, getToken: () => credentialStore.read(), fetch: options.server.fetch });
  const app: ReactElement = (
    <BoardApp
      baseUrl={baseUrl} pairingSuccessDelayMs={0}
      apiBundle={apiBundle} eventStreamAdapter={feed.toAdapter()} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale={options.locale ?? "zh-CN"} onReload={() => undefined}
      now={() => Date.now()} deviceEnvironment={deviceEnvironmentFor(options.device)}
      locationHistory={options.locationHistory ?? idleLocation()}
    />
  );
  const rendered = render(app);
  return { feed, credentialStore, unmount: () => { stopSwRegistration(); rendered.unmount(); } };
}

export function makeAlertQuestion(raw: Record<string, unknown>): PendingQuestion {
  const parsed = ListQuestionsOutputSchema.parse({ serverTime: SERVER_TIME, totalCount: 1, groups: [], questions: [raw] });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing parsed question");
  return first;
}

type SwSceneOverrides = Pick<FakeServiceWorkerOptions, "focusFails" | "dropPostMessage" | "holdPostMessage" | "windowUrls">;

export interface ConnectedBoardScene {
  readonly server: AlertsFakeServer;
  readonly caches: CacheStorage;
  readonly indexedDb: FakeIndexedDb;
  readonly env: FakePushEnvironment;
  readonly feed: () => BoardEventFeed;
  readonly pageToSwMessages: readonly unknown[];
  clearPageToSwMessages(): void;
  sw(): BootedServiceWorker;
  restartSw(overrides?: SwSceneOverrides): Promise<BootedServiceWorker>;
  claimNewSw(overrides?: SwSceneOverrides): Promise<BootedServiceWorker>;
  reopenAtUrl(targetUrl: string): void;
  reopenAfterSwRestart(targetUrl: string, overrides?: SwSceneOverrides): Promise<BootedServiceWorker>;
  simulateSystemTapWithoutClickEvent(alertIndex?: number): void;
  unmount(): void;
}

function mountLiveLocationBoard(params: {
  readonly device: DeviceKind; readonly server: AlertsFakeServer; readonly snapshot: Segment5BoardEvent | null;
  readonly locale?: Locale; readonly credentialStore: CredentialStore;
}): RenderedAlertsBoard {
  return renderAlertsBoard({
    server: params.server, device: params.device, snapshot: params.snapshot,
    ...(params.locale !== undefined ? { locale: params.locale } : {}),
    baseUrl: BOARD_ORIGIN, credentialStore: params.credentialStore,
    locationHistory: {
      location: window.location, history: window.history,
      addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
    },
  });
}

function dispatchPageLeavingEvents(): void {
  act(() => {
    if (document.visibilityState !== "hidden") setDocumentVisibility("hidden", true);
    const pageHide = typeof PageTransitionEvent === "function"
      ? new PageTransitionEvent("pagehide", { persisted: false })
      : Object.assign(new Event("pagehide"), { persisted: false });
    window.dispatchEvent(pageHide);
  });
}

async function bootSceneServiceWorker(
  caches: CacheStorage, indexedDb: FakeIndexedDb, env: FakePushEnvironment, overrides: SwSceneOverrides = {},
): Promise<BootedServiceWorker> {
  const next = await bootConnectedServiceWorker({
    origin: BOARD_ORIGIN, caches, indexedDb, windowUrls: overrides.windowUrls ?? [window.location.href],
    ...(overrides.focusFails !== undefined ? { focusFails: overrides.focusFails } : {}),
    ...(overrides.dropPostMessage !== undefined ? { dropPostMessage: overrides.dropPostMessage } : {}),
    ...(overrides.holdPostMessage !== undefined ? { holdPostMessage: overrides.holdPostMessage } : {}),
    onWindowMessage: (message) => { env.postFromServiceWorker(message); },
  });
  if ((next.listeners.get("activate") ?? []).length > 0) await next.dispatch("activate", {}, false);
  return next;
}

function createSwMessageTracker(getActiveSw: () => BootedServiceWorker | null, getClientSeq: () => number) {
  const pending: Promise<unknown>[] = [];
  const forward = (msg: ServiceWorkerMessageForward): void => {
    const targetSw = getActiveSw();
    if (targetSw === null) return;
    const clientId = msg.clientId ?? `window-client-${String(getClientSeq())}`;
    const clientUrl = msg.clientUrl ?? window.location.href;
    pending.push(
      targetSw
        .receivePageMessage({ data: msg.data, ports: msg.ports, reply: msg.reply, clientId, clientUrl })
        .catch((err: unknown) => ({ ok: false, reason: err instanceof Error ? err.message : String(err) })),
    );
  };
  return { forward, drain: async () => { await Promise.all(pending.splice(0)); } };
}

/** 把真 BoardApp 与真 service-worker.ts 用同一份 CacheStorage / IndexedDB 和双向消息通道接起来。 */
export async function mountConnectedAlertScene(params: {
  readonly device: DeviceKind; readonly server: AlertsFakeServer; readonly snapshot: Segment5BoardEvent | null;
  readonly locale?: Locale; readonly initialUrl?: string; readonly caches?: CacheStorage; readonly indexedDb?: FakeIndexedDb;
  readonly credentialStore?: CredentialStore; readonly swOptions?: Pick<FakeServiceWorkerOptions, "focusFails" | "dropPostMessage" | "holdPostMessage">;
}): Promise<ConnectedBoardScene> {
  setWindowOriginUrl(new URL(params.initialUrl ?? "/", BOARD_ORIGIN).toString());
  const caches = params.caches ?? createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = params.indexedDb ?? createFakeIndexedDb();
  let activeSw: BootedServiceWorker | null = null;
  let clientSeq = 1;
  const swMessages = createSwMessageTracker(() => activeSw, () => clientSeq);
  const env = installFakePushEnvironment({ device: params.device, permission: "granted", caches, indexedDb, onServiceWorkerMessage: swMessages.forward });
  const bootSw: ConnectedBoardScene["restartSw"] = async (overrides = {}) => {
    activeSw = await bootSceneServiceWorker(caches, indexedDb, env, overrides);
    return activeSw;
  };
  await bootSw(params.swOptions);
  let mounted = mountLiveLocationBoard({ ...params, credentialStore: params.credentialStore ?? await createSeededIndexedDbCredentialStore(indexedDb) });
  const unmountCurrent = (): void => { mounted.unmount(); cleanup(); };
  const mountNextPageAt = (targetUrl: string): void => {
    clientSeq += 1;
    env.advanceWindowClient();
    setDocumentVisibility("visible", false);
    setWindowOriginUrl(new URL(targetUrl, BOARD_ORIGIN).toString());
    const nextStore = params.credentialStore ?? createBrowserCredentialStore({ storage: createMemoryStorage(), indexedDb });
    mounted = mountLiveLocationBoard({ ...params, credentialStore: nextStore });
  };
  const reopenAtUrl = (targetUrl: string): void => { dispatchPageLeavingEvents(); unmountCurrent(); mountNextPageAt(targetUrl); };
  return {
    server: params.server, caches, indexedDb, env, feed: () => mounted.feed,
    pageToSwMessages: env.pageToSwMessages, clearPageToSwMessages: () => { env.clearPageToSwMessages(); },
    sw: () => { if (activeSw === null) throw new Error("service worker not booted"); return activeSw; },
    restartSw: bootSw,
    claimNewSw: async (overrides = {}) => { const next = await bootSw(overrides); env.switchServiceWorkerController({ onServiceWorkerMessage: swMessages.forward }); return next; },
    reopenAtUrl,
    reopenAfterSwRestart: async (targetUrl, overrides = {}) => {
      dispatchPageLeavingEvents(); unmountCurrent();
      await flushCrossThreadMessages(); await swMessages.drain();
      const next = await bootSw(overrides);
      env.switchServiceWorkerController({ onServiceWorkerMessage: swMessages.forward });
      mountNextPageAt(targetUrl);
      return next;
    },
    simulateSystemTapWithoutClickEvent: (alertIndex = 0) => {
      const navUrl = shownNavigateUrl(activeSw?.alerts[alertIndex]);
      if (navUrl !== undefined && navUrl.length > 0) reopenAtUrl(navUrl);
      else act(() => { setDocumentVisibility("visible", true); });
    },
    unmount: unmountCurrent,
  };
}
