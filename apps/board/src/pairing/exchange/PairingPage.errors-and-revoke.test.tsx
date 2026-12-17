// @vitest-environment happy-dom
import type { ConversationEvent, Segment5BoardEvent } from "@orca-board/contract";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  makeSeg3BoardSnapshot,
} from "../../testing/conversation/board-conversation-test-fixture.ts";
import { OWNER_TOKEN_STORAGE_KEY, createBrowserCredentialStore } from "../shell/auth.ts";
import {
  readTokenFromIndexedDb,
  type IndexedDbDatabaseLike,
  type IndexedDbFactoryLike,
  type IndexedDbObjectStoreLike,
  type IndexedDbOpenRequestLike,
  type IndexedDbRequestLike,
  type IndexedDbTransactionLike,
} from "../shell/indexed-db-credentials.ts";

const HAN_RE = /\p{Script=Han}/u;
const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const SUBMIT_BUTTON_NAME = /配对|连接|提交|pair|connect|submit/iu;
const NOW_ISO = "2026-12-15T08:00:00.000Z";
const VALID_TOKEN = `orca_${"a".repeat(43)}`;

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

function makeCompletedIdbRequest(result: unknown, onSettle?: () => void): IndexedDbRequestLike {
  const listeners: Array<() => void> = [];
  queueMicrotask(() => {
    for (const fn of listeners) fn();
    onSettle?.();
  });
  return {
    result,
    error: null,
    addEventListener: (type, fn) => {
      if (type === "success") listeners.push(fn);
    },
  };
}

function makeMemoryIdbStore(
  bucket: Map<string, string>,
  fireComplete: () => void,
): IndexedDbObjectStoreLike {
  return {
    get: (key) => makeCompletedIdbRequest(bucket.get(key)),
    put: (val, key = "device-token") => {
      bucket.set(key, val);
      return makeCompletedIdbRequest(key, fireComplete);
    },
    delete: (key) => {
      bucket.delete(key);
      return makeCompletedIdbRequest(undefined, fireComplete);
    },
  };
}

function makeMemoryIdbDatabase(bucket: Map<string, string>): IndexedDbDatabaseLike {
  return {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    close: () => undefined,
    transaction: (): IndexedDbTransactionLike => {
      const complete: Array<() => void> = [];
      const fireComplete = (): void => {
        queueMicrotask(() => {
          for (const fn of complete) fn();
        });
      };
      return {
        error: null,
        addEventListener: (type, fn) => {
          if (type === "complete") complete.push(fn);
        },
        objectStore: () => makeMemoryIdbStore(bucket, fireComplete),
      };
    },
  };
}

function createMemoryIndexedDb(): IndexedDbFactoryLike {
  const bucket = new Map<string, string>();
  return {
    open(): IndexedDbOpenRequestLike {
      const ok: Array<() => void> = [];
      queueMicrotask(() => {
        for (const fn of ok) fn();
      });
      return {
        result: makeMemoryIdbDatabase(bucket),
        error: null,
        addEventListener: (type, fn) => {
          if (type === "success") ok.push(fn);
        },
      };
    },
  };
}

function makeErrorFetch(
  getMode: () => "invalid" | "rate_limited" | "offline",
): typeof globalThis.fetch {
  return () => {
    const mode = getMode();
    if (mode === "offline") return Promise.reject(new TypeError("Failed to fetch"));
    if (mode === "rate_limited") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            defined: true, code: "RATE_LIMITED", status: 429, message: "RATE_LIMITED",
            data: { params: { retryAfterMs: 1_000 }, retryable: true, aiHint: "retry_with_backoff" },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({ defined: true, code: "INVALID_ONE_TIME_CODE", status: 401, message: "INVALID_ONE_TIME_CODE" }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
    );
  };
}

it("surfaces distinct bilingual alerts for invalid code, 429 rate limit with seconds, and unreachable backend", async () => {
  const user = userEvent.setup();
  let mode: "invalid" | "rate_limited" | "offline" = "invalid";
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => null,
    fetch: makeErrorFetch(() => mode),
  });

  render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={createBrowserCredentialStore(createMemoryStorage())}
      initialLocale="zh-CN"
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
      deviceEnvironment={{
        userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/131.0.0.0 Mobile Safari/537.36",
        platform: "Linux armv81",
        maxTouchPoints: 5,
      }}
    />,
  );

  const codeInput = screen.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
  await user.type(codeInput, "bad");
  await user.click(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME }));
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toMatch(/不对|无效|过期/u);

  await user.clear(codeInput);
  await user.type(codeInput, "2345-6789");
  await user.click(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME }));
  await waitFor(() => { expect(screen.getByRole("alert").textContent).toMatch(/不对|无效|过期/u); });
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(codeInput).toHaveProperty("value", "2345-6789");
  expect(screen.getByText("已过期")).toBeTruthy();
  expect(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME }).textContent).toBe("重新配对");
  const zhInvalid = screen.getByRole("alert").textContent;

  mode = "rate_limited";
  await user.click(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME }));
  await waitFor(() => { expect(screen.getByRole("alert").textContent).toMatch(/稍后|太快|频繁|再试|秒/u); });
  const zhRateLimited = screen.getByRole("alert").textContent;
  expect(zhRateLimited).toContain("1");

  mode = "offline";
  await user.click(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME }));
  await waitFor(() => { expect(screen.getByRole("alert").textContent).toMatch(/连不上|不可达|无法连接|断开|网络/u); });
  const zhOffline = screen.getByRole("alert").textContent;
  expect(new Set([zhInvalid, zhRateLimited, zhOffline]).size).toBe(3);

  await user.click(screen.getByTestId("locale-toggle"));
  const enOffline = screen.getByRole("alert").textContent;
  expect(enOffline).toMatch(/cannot connect|unreachable|unavailable|network/iu);
  expect(HAN_RE.test(enOffline)).toBe(false);
});

function createRevokableBoardFetch(
  isRevoked: () => boolean,
  convStream: QueueStream<ConversationEvent>,
): typeof globalThis.fetch {
  const baseFetch = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    convStream,
  );
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    if (isRevoked()) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ defined: true, code: "UNAUTHORIZED", status: 401, message: "UNAUTHORIZED" }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (new URL(req.url).pathname === "/api/questions") {
      return Promise.resolve(
        new Response(
          JSON.stringify({ serverTime: NOW_ISO, totalCount: 0, questions: [], groups: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return baseFetch(input, init);
  };
}

it("wipes IndexedDB and localStorage credentials plus conversation and AI list memory on 401", async () => {
  const user = userEvent.setup();
  const storage = createMemoryStorage();
  const indexedDb = createMemoryIndexedDb();
  const credentialStore = createBrowserCredentialStore({ storage, indexedDb, storageManager: null });
  credentialStore.write(VALID_TOKEN);
  let revoked = false;
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const eventStreamAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => {
      const stream = new QueueStream<Segment5BoardEvent>();
      stream.push(makeSeg3BoardSnapshot());
      return Promise.resolve(stream.toIterable(args[1].signal));
    },
  };
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: createRevokableBoardFetch(() => revoked, convStream),
  });

  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventStreamAdapter} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale="zh-CN"
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );

  const list = await screen.findByTestId("sidebar-project-list");
  const toggle = list.querySelector('[data-testid^="project-row-"] [aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(await screen.findByTestId("agent-open-m1:t1"));
  await screen.findByText("All done!");
  await waitFor(async () => {
    expect(await readTokenFromIndexedDb(indexedDb)).toEqual({ ok: true, token: VALID_TOKEN });
  });
  storage.setItem(OWNER_TOKEN_STORAGE_KEY, VALID_TOKEN);

  revoked = true;
  await user.click(screen.getByTestId("agent-open-m1:t2"));

  await screen.findByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
  const mainText = screen.getByRole("main").textContent;
  expect(mainText).not.toContain("claude-live");
  expect(mainText).not.toContain("All done!");
  expect(credentialStore.read()).toBeNull();
  expect(storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBeNull();
  await waitFor(async () => {
    expect(await readTokenFromIndexedDb(indexedDb)).toEqual({ ok: true, token: null });
  });
});

it("renders only one role=alert banner when unauthenticated pairing receives 426 CONTRACT_VERSION_MISMATCH under reload guard", async () => {
  let reloadCalls = 0;
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => null,
    fetch: () => Promise.resolve(new Response(
      JSON.stringify({ defined: true, code: "CONTRACT_VERSION_MISMATCH", status: 426, message: "CONTRACT_VERSION_MISMATCH" }),
      { status: 426, headers: { "content-type": "application/json" } },
    )),
  });
  render(
    <BoardApp
      apiBundle={apiBundle} credentialStore={createBrowserCredentialStore(createMemoryStorage())}
      initialLocale="zh-CN" onReload={() => { reloadCalls += 1; }}
      locationHistory={{ location: { pathname: "/", search: "", hash: "#code=otc_mismatch_426" }, history: { replaceState: () => undefined } }}
    />,
  );
  await waitFor(() => { expect(reloadCalls).toBe(1); });
  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]?.textContent).toContain("后台已更新，正在刷新看板以同步版本。");
  expect(screen.getByTestId("auth-required")).toBeTruthy();
});
