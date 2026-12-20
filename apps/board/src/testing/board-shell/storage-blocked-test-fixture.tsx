// 验收测试：#944 共用夹具。只碰外面看得到的东西：全局的两种浏览器存储（整个换成「被禁」的样子）、
// window.location.reload（换成计数替身，不真刷新）、控制台报错 / 未捕获错误、整页 BoardApp 的渲染结果。
// 不绑工人将来新建的安全模块的路径或函数名。
import type { ConversationEvent, Segment5BoardEvent } from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { act, render } from "@testing-library/react";
import { vi, type MockInstance } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage, makeSeg3BoardSnapshot } from "../conversation/board-conversation-test-fixture.ts";
import { createApiFetch } from "./foreground-version-update-test-fixture.tsx";

const BASE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const STORAGE_NAMES = ["localStorage", "sessionStorage"] as const;

/** 两种「存储被禁」：一取 window.localStorage / sessionStorage 就抛；或者取得到，但读写删都抛。 */
export type BlockMode = "getter-throws" | "methods-throw";

function throwSecurityError(): never {
  throw new DOMException("The operation is insecure.", "SecurityError");
}

const THROWING_STORAGE: Storage = {
  get length(): number {
    return throwSecurityError();
  },
  key: throwSecurityError,
  getItem: throwSecurityError,
  setItem: throwSecurityError,
  removeItem: throwSecurityError,
  clear: throwSecurityError,
};

const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();

/** localStorage 与 sessionStorage 同时被禁（window 与 globalThis 是同一个对象，一次换掉）。 */
export function blockBrowserStorages(mode: BlockMode): void {
  for (const name of STORAGE_NAMES) {
    if (!savedDescriptors.has(name)) savedDescriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    const get = mode === "getter-throws" ? throwSecurityError : (): Storage => THROWING_STORAGE;
    Object.defineProperty(globalThis, name, { configurable: true, get });
  }
}

export function restoreBrowserStorages(): void {
  for (const [name, descriptor] of savedDescriptors) {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
    else Object.defineProperty(globalThis, name, descriptor);
  }
  savedDescriptors.clear();
}

/** 把真刷新换成计数替身。 */
export function stubPageReload(): MockInstance<() => void> {
  return vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
}

const SECURITY_PATTERN = /SecurityError|insecure/u;

function describeValue(value: unknown): string {
  if (value instanceof Error || value instanceof DOMException) return `${value.name}: ${value.message}`;
  return String(value);
}

interface NodeProcessLike {
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  off(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}

function isNodeProcessLike(value: unknown): value is NodeProcessLike {
  return typeof value === "object" && value !== null && "on" in value && typeof value.on === "function" &&
    "off" in value && typeof value.off === "function";
}

function readNodeProcess(): NodeProcessLike {
  const nodeProcess: unknown = Reflect.get(globalThis, "process");
  if (!isNodeProcessLike(nodeProcess)) throw new Error("test runner must expose process.on/off");
  return nodeProcess;
}

export interface ErrorWatch {
  /** 控制台 error、window 的 error / unhandledrejection、进程级未处理的 Promise 拒绝里，和存储被禁有关的那些。 */
  readonly securityErrors: () => readonly string[];
  readonly stop: () => void;
}

export function watchUncaughtErrors(): ErrorWatch {
  const seen: string[] = [];
  const consoleSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    seen.push(args.map(describeValue).join(" "));
  });
  const onWindowError = (event: ErrorEvent): void => { seen.push(describeValue(event.error ?? event.message)); };
  const onWindowRejection = (event: PromiseRejectionEvent): void => { seen.push(describeValue(event.reason)); };
  const onProcessRejection = (reason: unknown): void => { seen.push(describeValue(reason)); };
  window.addEventListener("error", onWindowError);
  window.addEventListener("unhandledrejection", onWindowRejection);
  const nodeProcess = readNodeProcess();
  nodeProcess.on("unhandledRejection", onProcessRejection);
  return {
    securityErrors: () => seen.filter((line) => SECURITY_PATTERN.test(line)),
    stop: () => {
      consoleSpy.mockRestore();
      window.removeEventListener("error", onWindowError);
      window.removeEventListener("unhandledrejection", onWindowRejection);
      nodeProcess.off("unhandledRejection", onProcessRejection);
    },
  };
}

/** 看板事件流：先正常推一份快照；upgradeServer() 之后旧连接断开，再连就回 426（服务端已是新版本）。 */
export class UpgradableEventStream {
  private upgraded = false;
  private readonly live = new QueueStream<Segment5BoardEvent>();
  readonly adapter: EventStreamAdapter = {
    subscribeEvents: (...args) => {
      if (this.upgraded) {
        return Promise.reject(new ORPCError("CONTRACT_VERSION_MISMATCH", { status: 426, message: "CONTRACT_VERSION_MISMATCH" }));
      }
      return Promise.resolve(this.live.toIterable(args[1].signal));
    },
  };

  constructor() {
    this.live.push(makeSeg3BoardSnapshot());
  }

  upgradeServer(): void {
    this.upgraded = true;
    this.live.close();
  }
}

function readUrl(input: RequestInfo | URL): URL {
  return new URL(input instanceof Request ? input.url : String(input), window.location.href);
}

function jsonReply(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

/** 复用切回前台查版本的假接口（GET /health 落到 installHealthStub 打桩的全局 fetch），另外让服务端默认语言为空，语言只看浏览器。 */
function createApiFetchWithoutServerLocale(): typeof globalThis.fetch {
  const base = createApiFetch();
  return (input, init) => {
    if (readUrl(input).pathname === "/api/board/settings") return Promise.resolve(jsonReply({ defaultLocale: null }));
    return base(input, init);
  };
}

/** 挂一个已登录的看板。故意不传 onReload：刷新必须走看板自己的默认做法（window.location.reload）。也不传 initialLocale：语言照默认判断。 */
export function mountBoardWithoutReloadProp(events: EventStreamAdapter): void {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner-944");
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      baseUrl={BASE_ORIGIN}
      apiBundle={createBoardApiClient({ baseUrl: BASE_ORIGIN, getToken: () => credentialStore.read(), fetch: createApiFetchWithoutServerLocale() })}
      eventStreamAdapter={events}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      now={() => Date.now()}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
}

export function setNavigatorLanguage(lang: string): void {
  Object.defineProperty(window.navigator, "language", { configurable: true, value: lang });
}

function setPageVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

/** 切到后台；during() 在后台期间执行（例如服务端换了新版本）；停 60 秒后切回前台，再给重连留 5 秒。 */
export async function backgroundWhile(during: () => void): Promise<void> {
  act(() => { setPageVisibility("hidden"); });
  during();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  act(() => { setPageVisibility("visible"); });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
}
