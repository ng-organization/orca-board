// @vitest-environment happy-dom
import type { ConversationEvent, Segment5BoardEvent } from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore, type StorageLike } from "../../pairing/shell/auth.ts";
import { writeTokenToIndexedDb, type IndexedDbFactoryLike } from "../../pairing/shell/indexed-db-credentials.ts";
import { createBoardApiClient, type BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { QueueStream, createFakeSeg3Fetch, makeSeg3BoardSnapshot } from "../conversation/board-conversation-test-fixture.ts";
import { openBoardPage } from "../sidebar-tabs/open-board-page-test-fixture.ts";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

function createSimpleIndexedDb(): IndexedDbFactoryLike {
  const bucket = new Map<string, string>();
  return {
    open() {
      const upgrade: Array<() => void> = [];
      const ok: Array<() => void> = [];
      queueMicrotask(() => { for (const fn of upgrade) fn(); for (const fn of ok) fn(); });
      return {
        error: null,
        result: {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({}),
          close: () => undefined,
          transaction: () => {
            const complete: Array<() => void> = [];
            const fireComplete = (): void => { queueMicrotask(() => { for (const fn of complete) fn(); }); };
            return {
              error: null,
              addEventListener: (t, fn) => { if (t === "complete") complete.push(fn); },
              objectStore: () => ({
                get: (k) => {
                  const s: Array<() => void> = [];
                  queueMicrotask(() => { for (const fn of s) fn(); });
                  return { result: bucket.get(k), error: null, addEventListener: (t, fn) => { if (t === "success") s.push(fn); } };
                },
                put: (v, k = "device-token") => {
                  const s: Array<() => void> = [];
                  queueMicrotask(() => { bucket.set(k, v); for (const fn of s) fn(); fireComplete(); });
                  return { result: k, error: null, addEventListener: (t, fn) => { if (t === "success") s.push(fn); } };
                },
                delete: (k) => {
                  const s: Array<() => void> = [];
                  queueMicrotask(() => { bucket.delete(k); for (const fn of s) fn(); fireComplete(); });
                  return { result: undefined, error: null, addEventListener: (t, fn) => { if (t === "success") s.push(fn); } };
                },
              }),
            };
          },
        },
        addEventListener(t, fn) {
          if (t === "upgradeneeded") upgrade.push(fn);
          else if (t === "success") ok.push(fn);
        },
      };
    },
  };
}

function createFailingMarkReadApiBundle(
  getToken: () => string | null,
  convStream: QueueStream<ConversationEvent>,
  getMode: () => "rate_limit" | "server_error",
): BoardApiClientBundle {
  const baseFetch = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream);
  return createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken,
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const pathname = decodeURIComponent(new URL(req.url).pathname);
      if (pathname === "/api/questions") {
        return Promise.resolve(new Response(JSON.stringify({ serverTime: "2026-12-07T10:10:00.000Z", totalCount: 0, questions: [], groups: [] }), { status: 200, headers: { "content-type": "application/json" } }));
      }
      if (req.method === "POST" && /\/agents\/[^/]+\/read$/u.test(pathname)) {
        const isRateLimit = getMode() === "rate_limit";
        return Promise.resolve(new Response(JSON.stringify({
          defined: true, code: isRateLimit ? "RATE_LIMITED" : "INTERNAL_ERROR", status: isRateLimit ? 429 : 500, message: "ERR",
          data: { params: isRateLimit ? { retryAfterMs: 12_000 } : {} },
        }), { status: isRateLimit ? 429 : 500, headers: { "content-type": "application/json" } }));
      }
      return baseFetch(input, init);
    },
  });
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  globalThis.sessionStorage.clear();
});

it("clears stored credentials and memory on 401 UNAUTHORIZED and never resurrects after failed code exchange", async () => {
  const idb = createSimpleIndexedDb();
  await writeTokenToIndexedDb(idb, "tok-revoked");
  const credentialStore = createBrowserCredentialStore({ storage: createMemoryStorage(), indexedDb: idb, storageManager: null });
  const hashListeners = new Set<() => void>();
  const locState = { pathname: "/", search: "", hash: "" };
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: () => Promise.resolve(new Response(JSON.stringify({ defined: true, code: "INVALID_ONE_TIME_CODE", status: 401, message: "INVALID_ONE_TIME_CODE" }), { status: 401, headers: { "content-type": "application/json" } })),
  });

  render(
    <BoardApp
      apiBundle={apiBundle} credentialStore={credentialStore} initialLocale="zh-CN"
      locationHistory={{
        location: locState, history: { replaceState: () => { locState.hash = ""; } },
        addEventListener: (...args) => { hashListeners.add(args[1]); },
        removeEventListener: (...args) => { hashListeners.delete(args[1]); },
      }}
      eventStreamAdapter={{ subscribeEvents: () => Promise.reject(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" })) }}
    />,
  );
  await waitFor(() => { expect(screen.getByTestId("error-banner")).toBeTruthy(); });
  expect(credentialStore.read()).toBeNull();

  locState.hash = "#code=otc_bad_retry";
  for (const fn of hashListeners) fn();
  await waitFor(() => { expect(screen.getByTestId("error-banner").textContent).toContain("一次性码无效或已过期。"); });
  expect(credentialStore.read()).toBeNull();
  expect(screen.getByTestId("auth-required")).toBeTruthy();
});

it("triggers reload callback on 426 CONTRACT_VERSION_MISMATCH", async () => {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-valid");
  let reloadCount = 0;
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={credentialStore} initialLocale="zh-CN" onReload={() => { reloadCount += 1; }}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
      eventStreamAdapter={{ subscribeEvents: () => Promise.reject(new ORPCError("CONTRACT_VERSION_MISMATCH", { status: 426, message: "CONTRACT_VERSION_MISMATCH" })) }}
    />,
  );
  await waitFor(() => { expect(reloadCount).toBe(1); });
  expect(screen.getByText("后台已更新，正在刷新看板以同步版本。")).toBeTruthy();
});

it("preserves INVALID_ONE_TIME_CODE banner when hydrate() unexpectedly rejects, and surfaces standalone hydrate errors", async () => {
  const failingHydrateStore = { read: () => null, write: () => undefined, clear: () => undefined, hydrate: () => Promise.reject(new Error("Unexpected IDB failure")) };
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => null,
    fetch: () => Promise.resolve(new Response(JSON.stringify({ defined: true, code: "INVALID_ONE_TIME_CODE", status: 401, message: "INVALID_ONE_TIME_CODE" }), { status: 401, headers: { "content-type": "application/json" } })),
  });
  const view = render(
    <BoardApp
      apiBundle={apiBundle} credentialStore={failingHydrateStore} initialLocale="zh-CN"
      locationHistory={{ location: { pathname: "/", search: "", hash: "#code=otc_expired_test" }, history: { replaceState: () => undefined } }}
    />,
  );

  await waitFor(() => { expect(screen.getByTestId("error-banner").textContent).toContain("一次性码无效或已过期。"); });
  await Promise.resolve();
  await Promise.resolve();
  expect(screen.getByTestId("error-banner").textContent).toContain("一次性码无效或已过期。");
  view.unmount();

  render(
    <BoardApp
      apiBundle={apiBundle} credentialStore={failingHydrateStore} initialLocale="zh-CN"
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  await waitFor(() => { expect(screen.getByTestId("error-banner").textContent).toContain("内部发生未预期错误。"); });
});

it("keeps wide-viewport devices page unlocked before snapshot arrives and locks once versionMismatch mounts workspace", async () => {
  const originalMatchMedia: unknown = Reflect.get(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(min-width: 1024px)", media: query, onchange: null,
      addListener: () => undefined, removeListener: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
    }),
  });
  let rejectSse: (err: unknown) => void = () => undefined;
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-valid");
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (new URL(req.url).pathname === "/api/devices") {
        return Promise.resolve(new Response(JSON.stringify({
          serverTime: "2026-12-15T12:00:00.000Z", currentDeviceId: "dev:0194b8c2a1f00099",
          devices: [{ id: "dev:0194b8c2a1f00099", name: "Wide Mac", pairedAt: "2026-12-15T12:00:00.000Z", lastUsedAt: "2026-12-15T12:00:00.000Z" }],
        }), { status: 200, headers: { "content-type": "application/json" } }));
      }
      return Promise.resolve(new Response(JSON.stringify({ serverTime: "2026-12-15T12:00:00.000Z", totalCount: 0, questions: [], groups: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    },
  });

  try {
    const view = render(
      <BoardApp
        apiBundle={apiBundle} credentialStore={credentialStore} initialLocale="zh-CN" onReload={() => undefined}
        locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
        eventStreamAdapter={{ subscribeEvents: () => new Promise((...args) => { rejectSse = args[1]; }) }}
      />,
    );
    const devicesBefore = await openBoardPage((el) => { el.click(); }, "devices");
    const shell = view.container.querySelector(".board-shell");
    expect(shell?.classList.contains("board-shell--detail-open")).toBe(false);
    expect(devicesBefore.closest(".board-detail-stage")).toBeNull();

    rejectSse(new ORPCError("CONTRACT_VERSION_MISMATCH", { status: 426, message: "CONTRACT_VERSION_MISMATCH" }));
    await waitFor(() => { expect(shell?.classList.contains("board-shell--detail-open")).toBe(true); });
    const devicesAfter = screen.getByTestId("devices-view");
    expect(devicesAfter.closest(".board-detail-stage")).not.toBeNull();
    const mismatchAlerts = screen.getAllByText("后台已更新，正在刷新看板以同步版本。");
    expect(mismatchAlerts).toHaveLength(1);
    const pos = devicesAfter.querySelector("header")?.compareDocumentPosition(mismatchAlerts[0] ?? devicesAfter) ?? 0;
    expect(Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  } finally {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  }
});

it("renders authenticated rate-limit and 500 error slim banners below conversation header and dismisses on click", async () => {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-valid-u16");
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  let markReadMode: "rate_limit" | "server_error" = "rate_limit";
  const apiBundle = createFailingMarkReadApiBundle(() => credentialStore.read(), convStream, () => markReadMode);
  const events = new QueueStream<Segment5BoardEvent>();
  events.push(makeSeg3BoardSnapshot());

  render(
    <BoardApp
      apiBundle={apiBundle} credentialStore={credentialStore} initialLocale="zh-CN" conversationStreamAdapter={convAdapter}
      eventStreamAdapter={{ subscribeEvents: (...args) => Promise.resolve(events.toIterable(args[1].signal)) }}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );

  const toggle = (await screen.findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) fireEvent.click(toggle);
  fireEvent.click(await screen.findByTestId("agent-open-m1:t1"));

  const banner = await screen.findByTestId("error-banner");
  const convView = screen.getByTestId("conversation-view");
  expect(screen.getAllByTestId("error-banner")).toHaveLength(1);
  expect(banner.textContent).toContain("12");
  expect(convView.textContent).toContain("All done!");
  const headerPos = convView.querySelector("header")?.compareDocumentPosition(banner) ?? 0;
  expect(Boolean(headerPos & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "知道了" }));
  expect(screen.queryByTestId("error-banner")).toBeNull();

  markReadMode = "server_error";
  fireEvent.click(screen.getByTestId("agent-open-m1:t1"));
  const err500 = await screen.findByTestId("error-banner");
  expect(err500.textContent).toContain("内部发生未预期错误。");
  fireEvent.click(screen.getByRole("button", { name: "知道了" }));
  expect(screen.queryByTestId("error-banner")).toBeNull();
});
