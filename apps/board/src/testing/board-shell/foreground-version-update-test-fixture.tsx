// 验收测试：#844 共用夹具。整页渲染看板，只碰外面看得到的东西：
// 全局 fetch 上的 GET /health、全局 caches、onReload、屏幕上的提示条（按角色和可见文字找）、输入框内容、两种浏览器存储。
// 不绑工人内部的函数名、data-testid、词典 key；提示条的字由各测试文件按语言传正则进来。
import type { ConversationEvent } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, vi, type Mock } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  makeSeg3BoardSnapshot,
} from "../conversation/board-conversation-test-fixture.ts";

const BASE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
/** 每次切到后台停留的时长：够长，不赌工人有没有自己的节流。 */
const BACKGROUND_STAY_MS = 60_000;

export type HealthReply =
  | { readonly kind: "build"; readonly buildId: unknown }
  | { readonly kind: "json"; readonly body: unknown }
  | { readonly kind: "status"; readonly status: number }
  | { readonly kind: "text"; readonly body: string }
  | { readonly kind: "reject" };

export const build = (buildId: unknown): HealthReply => ({ kind: "build", buildId });

export interface HealthStub {
  reply: HealthReply;
  /** 每次 GET /health 的地址和 fetch 带的 cache 选项。 */
  readonly calls: { readonly url: string; readonly cache: unknown }[];
}

function readUrl(input: RequestInfo | URL): URL {
  const raw = input instanceof Request ? input.url : String(input);
  return new URL(raw, window.location.href);
}

function respond(reply: HealthReply): Promise<Response> {
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (reply.kind === "reject") return Promise.reject(new TypeError("Failed to fetch"));
  if (reply.kind === "status") return Promise.resolve(json({ ok: false }, reply.status));
  if (reply.kind === "text") {
    return Promise.resolve(new Response(reply.body, { status: 200, headers: { "content-type": "application/json" } }));
  }
  if (reply.kind === "json") return Promise.resolve(json(reply.body));
  return Promise.resolve(json({ ok: true, buildId: reply.buildId }));
}

function isHealthPath(url: URL): boolean {
  return url.pathname === "/health";
}

/** 打桩全局 fetch：GET /health 按 stub.reply 回答并记下请求；其他请求一律 404。 */
export function installHealthStub(initial: HealthReply): HealthStub {
  const stub: HealthStub = { reply: initial, calls: [] };
  const fakeFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = readUrl(input);
    if (!isHealthPath(url)) return Promise.resolve(new Response("Not found", { status: 404 }));
    const cache: unknown = init?.cache ?? (input instanceof Request ? Reflect.get(input, "cache") : undefined);
    stub.calls.push({ url: url.toString(), cache });
    return respond(stub.reply);
  };
  vi.stubGlobal("fetch", fakeFetch);
  return stub;
}

export interface ShellCachesStub {
  readonly names: Set<string>;
  readonly deleted: string[];
  /** 按发生先后记下的「delete:<名字>」与「reload」。 */
  readonly events: string[];
}

export type CachesFailure = "none" | "keys-rejects" | "delete-rejects";

/** 打桩全局 caches（CacheStorage 的 keys / delete），删除动作写进 events，便于和 reload 比先后。 */
export function installShellCaches(events: string[], names: readonly string[], failure: CachesFailure = "none"): ShellCachesStub {
  const stub: ShellCachesStub = { names: new Set(names), deleted: [], events };
  const fake = {
    keys: (): Promise<string[]> =>
      failure === "keys-rejects" ? Promise.reject(new Error("SecurityError")) : Promise.resolve([...stub.names]),
    delete: (name: string): Promise<boolean> => {
      events.push(`delete:${name}`);
      if (failure === "delete-rejects") return Promise.reject(new Error("SecurityError"));
      stub.deleted.push(name);
      return Promise.resolve(stub.names.delete(name));
    },
    has: (name: string): Promise<boolean> => Promise.resolve(stub.names.has(name)),
    open: (): Promise<never> => Promise.reject(new Error("not used in this test")),
    match: (): Promise<undefined> => Promise.resolve(undefined),
  };
  vi.stubGlobal("caches", fake);
  return stub;
}

export function createApiFetch(): typeof globalThis.fetch {
  const seg3 = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    new QueueStream<ConversationEvent>(),
  );
  return (input, init) => {
    const url = readUrl(input);
    if (url.pathname === "/api/questions") {
      const body = { serverTime: "2026-12-07T10:10:00.000Z", totalCount: 0, questions: [], groups: [] };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    }
    // 工人若走 apiBundle 的 fetch 去拿 /health，也落到同一个全局假 fetch 上。
    if (isHealthPath(url)) return globalThis.fetch(input, init);
    return seg3(input, init);
  };
}

export interface VersionBoard {
  readonly onReload: Mock<() => void>;
}

/** 挂一个已登录的看板（BoardApp + onReload 替身）。events 传进来时，onReload 被调用会记一笔「reload」。 */
export function mountVersionBoard(locale: Locale, events?: string[]): VersionBoard {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner-844");
  const boardStream = new QueueStream<ReturnType<typeof makeSeg3BoardSnapshot>>();
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const onReload = vi.fn<() => void>(() => {
    events?.push("reload");
  });
  render(
    <BoardApp
      baseUrl={BASE_ORIGIN}
      apiBundle={createBoardApiClient({ baseUrl: BASE_ORIGIN, getToken: () => credentialStore.read(), fetch: createApiFetch() })}
      eventStreamAdapter={{ subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) }}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      initialLocale={locale}
      onReload={onReload}
      now={() => Date.now()}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSeg3BoardSnapshot());
  return { onReload };
}

/** 让挂着的 Promise、React 更新跑完（假计时器下推进一小段）。 */
export async function flushAsync(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
  }
}

/** 等挂载时那一次 /health 问完（基线）。 */
export async function waitForBaseline(health: HealthStub, atLeast = 1): Promise<void> {
  await waitFor(() => { expect(health.calls.length).toBeGreaterThanOrEqual(atLeast); });
  await flushAsync();
}

/** 打开 claude-coder（m1:t1）的对话，等输入框出来。 */
export async function openCoderConversation(): Promise<HTMLTextAreaElement> {
  const row = await screen.findByTestId("project-row-repo:1111111111111111");
  const toggle = row.querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) fireEvent.click(toggle);
  fireEvent.click(await screen.findByTestId("agent-open-m1:t1"));
  await screen.findByTestId("block-assistant-b-reply");
  const textarea = await screen.findByTestId("composer-textarea");
  if (!(textarea instanceof HTMLTextAreaElement)) throw new Error("composer-textarea is not a textarea");
  return textarea;
}

export function typeDraft(textarea: HTMLTextAreaElement, text: string): void {
  fireEvent.change(textarea, { target: { value: text } });
  expect(textarea.value).toBe(text);
}

function setVisibility(state: DocumentVisibilityState, dispatch: boolean): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  if (dispatch) document.dispatchEvent(new Event("visibilitychange"));
}

function resetVisibility(): void {
  setVisibility("visible", false);
}

export type ForegroundVia = "visibilitychange" | "pageshow";

/**
 * 切到后台停一会儿再切回页面。visibilitychange：hidden → visible 各派发一次；
 * pageshow：先 hidden（派发），再悄悄回到 visible、只派发 window 的 pageshow（iOS 从冻结里恢复时常见）。
 * reply 是切回页面那一刻 /health 的回答；返回切回页面之前 /health 已被问过几次。
 */
export async function returnToForeground(health: HealthStub, reply: HealthReply, via: ForegroundVia): Promise<number> {
  act(() => { setVisibility("hidden", true); });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(BACKGROUND_STAY_MS);
  });
  health.reply = reply;
  const before = health.calls.length;
  act(() => {
    if (via === "visibilitychange") {
      setVisibility("visible", true);
      return;
    }
    setVisibility("visible", false);
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  return before;
}

/** 切回页面并等这次查版本问完、结果处理完。 */
export async function foregroundAndSettle(health: HealthStub, reply: HealthReply, via: ForegroundVia = "visibilitychange"): Promise<void> {
  const before = await returnToForeground(health, reply, via);
  await waitFor(() => { expect(health.calls.length).toBeGreaterThan(before); });
  await flushAsync();
}

export interface BannerCopy {
  readonly text: RegExp;
  readonly button: RegExp;
}

/** 顶上「有新版本」提示条：role 为 status 或 alert、可见文字合 copy.text 的那一条。 */
export function queryUpdateBanner(copy: BannerCopy): HTMLElement | null {
  const candidates = [...screen.queryAllByRole("status"), ...screen.queryAllByRole("alert")];
  return candidates.find((el) => copy.text.test(el.textContent)) ?? null;
}

export async function findUpdateBanner(copy: BannerCopy): Promise<HTMLElement> {
  return waitFor(() => {
    const banner = queryUpdateBanner(copy);
    if (banner === null) throw new Error("update banner not shown");
    return banner;
  });
}

export function getBannerReloadButton(banner: HTMLElement, copy: BannerCopy): HTMLElement {
  return within(banner).getByRole("button", { name: copy.button });
}

/**
 * 手指点一下：pointer(touch) 按下松开 + touchstart/touchend；没有悬停、没有鼠标移动。
 * touchend 没被拦默认行为时，浏览器随后补发兼容的 mousedown / mouseup / click。
 */
export function tapWithFinger(el: HTMLElement): void {
  const touch = { pointerType: "touch", isPrimary: true, pointerId: 7 };
  fireEvent.pointerDown(el, touch);
  fireEvent.touchStart(el);
  fireEvent.pointerUp(el, touch);
  const compatMouseFollows = fireEvent.touchEnd(el);
  if (!compatMouseFollows) return;
  fireEvent.mouseDown(el);
  fireEvent.mouseUp(el);
  fireEvent.click(el);
}

/** 两种浏览器存储里，键和值都不含任何一段草稿原文。 */
export function expectStoragesFreeOf(fragments: readonly string[]): void {
  for (const storage of [globalThis.localStorage, globalThis.sessionStorage]) {
    const dump: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i) ?? "";
      dump.push(`${key}=${storage.getItem(key) ?? ""}`);
    }
    for (const fragment of fragments) {
      expect(dump.join("\n")).not.toContain(fragment);
    }
  }
}

export function expectNoAlerts(): void {
  expect(screen.queryByTestId("error-banner")).toBeNull();
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
}

export function resetBrowserState(): void {
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
  document.getSelection()?.removeAllRanges();
  resetVisibility();
}
