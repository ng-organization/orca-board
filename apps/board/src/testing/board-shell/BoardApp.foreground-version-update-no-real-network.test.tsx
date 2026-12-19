// @vitest-environment happy-dom
// 验收测试：#856 AC-1。看板单测里查版本（GET /health）不许落到浏览器全局 fetch 上真连本机端口。
// 改前：45 个挂 BoardApp 的单测文件把 apiBundle 的 fetch 换成了假服务器，/health 却还走全局 fetch，
// 在 happy-dom 里真的去连 localhost:3000，跑一遍刷两百多条 ECONNREFUSED。
// 这里照那些文件的三种挂法（带 baseUrl、不带 baseUrl、没登录的配对页）各挂一次：全局 fetch 换成「一碰就记下并失败」的替身，
// 断言它一次都没被叫到；/health 要落到注入的假服务器上，查版本照常工作（新构建号、没草稿 → 自动刷新）。
// 只认外面看得到的东西：两个 fetch 各收到什么请求、onReload 有没有被叫；不绑工人新加的参数名或函数名。
// 另有一条守「不注入时仍走浏览器全局 fetch」：BoardApp 自己建 apiBundle 时，/health 照旧问全局 fetch，运行时行为不变。
import type { ConversationEvent } from "@orca-board/contract";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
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
import {
  build,
  flushAsync,
  foregroundAndSettle,
  installHealthStub,
  resetBrowserState,
  waitForBaseline,
  type HealthStub,
} from "./foreground-version-update-test-fixture.tsx";

const BASE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetBrowserState();
});

afterEach(() => {
  cleanup();
  resetBrowserState();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function readUrl(input: RequestInfo | URL): URL {
  const raw = input instanceof Request ? input.url : String(input);
  return new URL(raw, window.location.href);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** 浏览器全局 fetch 的替身：记下每次请求的地址，然后像连不上本机端口那样失败（单测里落到这里就算出网）。 */
function installRealNetworkTrap(): string[] {
  const hits: string[] = [];
  const trap = (input: RequestInfo | URL): Promise<Response> => {
    hits.push(readUrl(input).toString());
    return Promise.reject(new TypeError("real network is not allowed in unit tests (would hit localhost:3000)"));
  };
  vi.stubGlobal("fetch", trap);
  return hits;
}

/** 注入给 apiBundle 的假服务器：GET /health 按 health.reply 回答并记下；/api/questions 回空；其余交给对话夹具。 */
function createInjectedServerFetch(health: HealthStub): typeof globalThis.fetch {
  const seg3 = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    new QueueStream<ConversationEvent>(),
  );
  return (input, init) => {
    const url = readUrl(input);
    if (url.pathname === "/health") {
      const cache: unknown = init?.cache ?? (input instanceof Request ? Reflect.get(input, "cache") : undefined);
      health.calls.push({ url: url.toString(), cache });
      const reply = health.reply;
      if (reply.kind !== "build") return Promise.resolve(jsonResponse({ ok: false }, 500));
      return Promise.resolve(jsonResponse({ ok: true, buildId: reply.buildId }));
    }
    if (url.pathname === "/api/questions") {
      return Promise.resolve(jsonResponse({ serverTime: "2026-12-07T10:10:00.000Z", totalCount: 0, questions: [], groups: [] }));
    }
    return seg3(input, init);
  };
}

type MountStyle = "authenticated-with-base-url" | "authenticated-without-base-url" | "pairing-page";

interface MountedBoard {
  readonly onReload: Mock<() => void>;
}

/** 照现有 45 个文件的挂法挂看板：网络只经 createBoardApiClient 注入的 fetch 和两个事件流替身。 */
function mountWithInjectedServer(style: MountStyle, serverFetch: typeof globalThis.fetch): MountedBoard {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  if (style !== "pairing-page") credentialStore.write("tok-owner-856");
  const boardStream = new QueueStream<ReturnType<typeof makeSeg3BoardSnapshot>>();
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const onReload = vi.fn<() => void>();
  render(
    <BoardApp
      {...(style === "authenticated-with-base-url" ? { baseUrl: BASE_ORIGIN } : {})}
      apiBundle={createBoardApiClient({ baseUrl: BASE_ORIGIN, getToken: () => credentialStore.read(), fetch: serverFetch })}
      eventStreamAdapter={{ subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) }}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      onReload={onReload}
      now={() => Date.now()}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  if (style !== "pairing-page") boardStream.push(makeSeg3BoardSnapshot());
  return { onReload };
}

const MOUNT_STYLES: readonly MountStyle[] = ["authenticated-with-base-url", "authenticated-without-base-url", "pairing-page"];

it.each(MOUNT_STYLES)(
  "AC-1（%s）：apiBundle 注入了假服务器时，挂载那次和切回页面那次查版本都不碰浏览器全局 fetch（不真连 localhost:3000）；/health 落到注入的假服务器上，新构建号、没草稿 → 照常自动刷新",
  async (style) => {
    const globalHits = installRealNetworkTrap();
    const serverHealth: HealthStub = { reply: build("b1"), calls: [] };
    const board = mountWithInjectedServer(style, createInjectedServerFetch(serverHealth));

    await flushAsync();
    expect(globalHits, "挂载时查版本落到了浏览器全局 fetch 上（单测里会真连本机端口、刷 ECONNREFUSED）").toEqual([]);
    await waitForBaseline(serverHealth);

    await foregroundAndSettle(serverHealth, build("b2"), "visibilitychange");
    await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
    expect(globalHits, "切回页面查版本落到了浏览器全局 fetch 上").toEqual([]);
    expect(serverHealth.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of serverHealth.calls) {
      expect(new URL(call.url).pathname).toBe("/health");
      expect(call.cache).toBe("no-store");
    }
  },
);

it("AC-1：不注入（BoardApp 自己建 apiBundle）时查版本仍问浏览器全局 fetch 的 GET /health，新构建号、没草稿 → 自动刷新（运行时行为不变）", async () => {
  const health = installHealthStub(build("b1"));
  const onReload = vi.fn<() => void>();
  render(
    <BoardApp
      credentialStore={createBrowserCredentialStore(createMemoryStorage())}
      initialLocale="zh-CN"
      onReload={onReload}
      now={() => Date.now()}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  await waitForBaseline(health);
  expect(health.calls.length).toBeGreaterThanOrEqual(1);

  await foregroundAndSettle(health, build("b2"), "pageshow");
  await waitFor(() => { expect(onReload).toHaveBeenCalledTimes(1); });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(onReload).toHaveBeenCalledTimes(1);
  for (const call of health.calls) {
    expect(new URL(call.url).pathname).toBe("/health");
  }
});
