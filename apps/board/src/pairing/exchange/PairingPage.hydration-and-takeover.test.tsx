// @vitest-environment happy-dom
import type { Segment5BoardEvent } from "@orca-board/contract";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  QueueStream, createMemoryStorage, makeSeg3BoardSnapshot,
} from "../../testing/conversation/board-conversation-test-fixture.ts";
import { createBrowserCredentialStore, type LocationHistoryLike } from "../shell/auth.ts";
import type {
  IndexedDbDatabaseLike, IndexedDbFactoryLike, IndexedDbOpenRequestLike, IndexedDbRequestLike,
} from "../shell/indexed-db-credentials.ts";
import type { ServiceWorkerContainerLike } from "../shell/register-service-worker.ts";

const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const SUBMIT_BUTTON_NAME = /配对|连接|提交|pair|connect|submit/iu;
const NOW_ISO = "2026-12-15T08:00:00.000Z";
const OLD_TOKEN = `orca_${"c".repeat(43)}`;
const NEW_TOKEN = `orca_${"d".repeat(43)}`;

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

async function findFirstByTestId(testId: string): Promise<HTMLElement> {
  const [first] = await screen.findAllByTestId(testId);
  if (first === undefined) throw new Error(`Missing testId: ${testId}`);
  return first;
}

async function expandFirstSidebarProject(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const list = await findFirstByTestId("sidebar-project-list");
  const toggle = list.querySelector('[data-testid^="project-row-"] [aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
}

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function createHashHarness(initialHash: string): {
  readonly target: LocationHistoryLike;
  readonly pushHash: (hash: string) => void;
} {
  const loc = { pathname: "/", search: "", hash: initialHash };
  const listeners = new Set<() => void>();
  return {
    target: {
      location: loc,
      history: {
        replaceState: (...args) => {
          const url = typeof args[2] === "string" ? args[2] : "";
          const idx = url.indexOf("#");
          loc.hash = idx >= 0 ? url.slice(idx) : "";
        },
      },
      addEventListener: (...args) => { listeners.add(args[1]); },
      removeEventListener: (...args) => { listeners.delete(args[1]); },
    },
    pushHash: (hash) => { loc.hash = hash; for (const fn of [...listeners]) fn(); },
  };
}

function createSnapshotStreamAdapter(): EventStreamAdapter {
  return {
    subscribeEvents: (...args) => {
      const stream = new QueueStream<Segment5BoardEvent>();
      stream.push(makeSeg3BoardSnapshot());
      return Promise.resolve(stream.toIterable(args[1].signal));
    },
  };
}

function createSwGate(): {
  readonly container: ServiceWorkerContainerLike;
  readonly claim: () => void;
  readonly listenerCount: () => number;
} {
  let controller: object | null = null;
  const listeners = new Set<() => void>();
  return {
    container: {
      get controller() { return controller; },
      register: () => Promise.resolve({ installing: { state: "installing", addEventListener: () => undefined } }),
      addEventListener: (...args) => { listeners.add(args[1]); },
      removeEventListener: (...args) => { listeners.delete(args[1]); },
    },
    claim: () => { controller = {}; for (const fn of [...listeners]) fn(); },
    listenerCount: () => listeners.size,
  };
}

const makeJsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const makeExchangeSuccessResponse = (token: string): Response =>
  makeJsonResponse({
    token, tokenType: "Bearer", identity: { kind: "owner" },
    device: { id: "dev:0194b8c2a1f04e7c", name: "Test Device", pairedAt: NOW_ISO, lastUsedAt: NOW_ISO },
    expiresAt: null,
  });

const makeUnauthorizedResponse = (): Response =>
  makeJsonResponse({ defined: true, code: "UNAUTHORIZED", status: 401, message: "UNAUTHORIZED" }, 401);

const makeEmptyQuestionsResponse = (): Response =>
  makeJsonResponse({ serverTime: NOW_ISO, totalCount: 0, questions: [], groups: [] });

it("clears pendingAttempt and returns to pairing page on 401 while authenticated #code= hashchange is pending", async () => {
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write(OLD_TOKEN);
  const loc = createHashHarness("");
  let releaseMarkRead401 = (): void => undefined;
  let markReadStarted = false;
  let exchangeStarted = false;
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: async (input, init) => {
      const pathname = decodeURIComponent(new URL((input instanceof Request ? input : new Request(input, init)).url).pathname);
      if (pathname === "/api/agents/m1:t1/read") {
        markReadStarted = true;
        await new Promise<void>((resolve) => { releaseMarkRead401 = resolve; });
        return makeUnauthorizedResponse();
      }
      if (pathname === "/api/pairing/exchange") {
        exchangeStarted = true;
        return new Promise<Response>(() => undefined);
      }
      return makeEmptyQuestionsResponse();
    },
  });

  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={createSnapshotStreamAdapter()}
      credentialStore={credentialStore} initialLocale="zh-CN" locationHistory={loc.target}
    />,
  );

  await expandFirstSidebarProject(user);
  await user.click(await findFirstByTestId("agent-open-m1:t1"));
  await waitFor(() => { expect(markReadStarted).toBe(true); });
  loc.pushHash("#code=otc_hashchange_while_authed");
  await waitFor(() => { expect(exchangeStarted).toBe(true); });
  releaseMarkRead401();

  await waitFor(() => {
    expect(screen.queryByTestId("auth-exchanging")).toBeNull();
    expect(screen.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME })).toBeDefined();
  });
  expect(credentialStore.read()).toBeNull();
});

it("ignores stale 401 from an older authenticated request while unauthenticated short-code re-pairing awaits SW takeover", async () => {
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write(OLD_TOKEN);
  const sw = createSwGate();
  let releaseStaleMarkRead401 = (): void => undefined;
  let markReadStarted = false;
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: async (input, init) => {
      const pathname = decodeURIComponent(new URL((input instanceof Request ? input : new Request(input, init)).url).pathname);
      if (pathname === "/api/agents/m1:t1/read") {
        markReadStarted = true;
        await new Promise<void>((resolve) => { releaseStaleMarkRead401 = resolve; });
        return makeUnauthorizedResponse();
      }
      if (pathname === "/api/terminals/m1:t2/pin") return makeUnauthorizedResponse();
      if (pathname === "/api/pairing/exchange") return makeExchangeSuccessResponse(NEW_TOKEN);
      return makeEmptyQuestionsResponse();
    },
  });

  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={createSnapshotStreamAdapter()}
      credentialStore={credentialStore} initialLocale="zh-CN" pairingSuccessDelayMs={0}
      locationHistory={createHashHarness("").target} serviceWorkerContainer={sw.container}
    />,
  );

  await expandFirstSidebarProject(user);
  await user.click(await findFirstByTestId("agent-open-m1:t1"));
  await waitFor(() => { expect(markReadStarted).toBe(true); });
  await user.click(await findFirstByTestId("terminal-pin-m1:t2"));

  const codeInput = await screen.findByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
  expect(credentialStore.read()).toBeNull();
  await user.type(codeInput, "w4hs-9k2m");
  await user.click(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME }));
  await waitFor(() => { expect(credentialStore.read()).toBe(NEW_TOKEN); });

  await act(async () => {
    releaseStaleMarkRead401();
    await flushMicrotasks();
  });
  expect(credentialStore.read()).toBe(NEW_TOKEN);

  sw.claim();
  await waitFor(() => { expect(screen.getByTestId("board-workspace").textContent).toContain("orca-board"); });
});

function makeMicrotaskIdbRequest<T>(result: T, onDone?: () => void): {
  readonly result: T; readonly error: null; addEventListener: IndexedDbRequestLike["addEventListener"];
} {
  const ok: Array<() => void> = [];
  queueMicrotask(() => { for (const fn of ok) fn(); onDone?.(); });
  return { result, error: null, addEventListener: (t, fn) => { if (t === "success") ok.push(fn); } };
}

function createGatedInitialReadIndexedDb(): {
  readonly indexedDb: IndexedDbFactoryLike;
  readonly releaseInitialRead: () => void;
} {
  const bucket = new Map<string, string>();
  let firstGet = true;
  let pendingFirstRead: (() => void) | null = null;
  const db: IndexedDbDatabaseLike = {
    objectStoreNames: { contains: () => true }, createObjectStore: () => ({}), close: () => undefined,
    transaction: () => {
      const complete: Array<() => void> = [];
      const done = (): void => { queueMicrotask(() => { for (const fn of complete) fn(); }); };
      return {
        error: null, addEventListener: (type, fn) => { if (type === "complete") complete.push(fn); },
        objectStore: () => ({
          get: (key) => {
            const ok: Array<() => void> = [];
            const req: { result: unknown; readonly error: null; addEventListener: IndexedDbRequestLike["addEventListener"] } = {
              result: undefined, error: null, addEventListener: (t, fn) => { if (t === "success") ok.push(fn); },
            };
            const finishRead = (): void => { req.result = bucket.get(key); for (const fn of ok) fn(); };
            if (firstGet) { firstGet = false; pendingFirstRead = () => { queueMicrotask(finishRead); }; }
            else queueMicrotask(finishRead);
            return req;
          },
          put: (val, key = "device-token") => { bucket.set(key, val); return makeMicrotaskIdbRequest(key, done); },
          delete: (key) => { bucket.delete(key); return makeMicrotaskIdbRequest(undefined, done); },
        }),
      };
    },
  };
  return {
    indexedDb: { open: (): IndexedDbOpenRequestLike => makeMicrotaskIdbRequest(db) },
    releaseInitialRead: () => { pendingFirstRead?.(); pendingFirstRead = null; },
  };
}

it("blocks slow initial IndexedDB hydration from bypassing waitForServiceWorkerTakeover after short-code submit", async () => {
  const user = userEvent.setup();
  const idb = createGatedInitialReadIndexedDb();
  const credentialStore = createBrowserCredentialStore({
    storage: createMemoryStorage(), indexedDb: idb.indexedDb, storageManager: null,
  });
  const sw = createSwGate();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: (input, init) => Promise.resolve(
      new URL((input instanceof Request ? input : new Request(input, init)).url).pathname === "/api/pairing/exchange"
        ? makeExchangeSuccessResponse(NEW_TOKEN) : makeEmptyQuestionsResponse(),
    ),
  });

  const view = render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={createSnapshotStreamAdapter()}
      credentialStore={credentialStore} initialLocale="zh-CN" pairingSuccessDelayMs={5_000}
      locationHistory={createHashHarness("").target} serviceWorkerContainer={sw.container}
    />,
  );

  await user.type(screen.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME }), "w4hs-9k2m");
  await user.click(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME }));
  await waitFor(() => { expect(sw.listenerCount()).toBe(1); });

  await act(async () => {
    idb.releaseInitialRead();
    await flushMicrotasks();
  });
  expect(screen.queryByTestId("board-workspace")).toBeNull();
  expect(screen.queryByTestId("sidebar-project-list")).toBeNull();
  expect(screen.queryByTestId("project-list")).toBeNull();

  sw.claim();
  await screen.findByTestId("auth-pair-success");
  expect(screen.queryByTestId("board-workspace")).toBeNull();
  await user.click(screen.getByTestId("auth-pair-enter-board"));
  await waitFor(() => { expect(screen.getByTestId("board-workspace").textContent).toContain("orca-board"); });
  view.unmount();
  expect(sw.listenerCount()).toBe(0);
});

it("does not stick on auth-exchanging when controllerchange addEventListener throws", async () => {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  const throwingSw: ServiceWorkerContainerLike = {
    controller: null, register: () => Promise.resolve({}),
    addEventListener: () => { throw new Error("ControllerChangeListenerDenied"); },
    removeEventListener: () => undefined,
  };
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: (input, init) => Promise.resolve(
      new URL((input instanceof Request ? input : new Request(input, init)).url).pathname === "/api/pairing/exchange"
        ? makeExchangeSuccessResponse(NEW_TOKEN) : makeEmptyQuestionsResponse(),
    ),
  });

  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={createSnapshotStreamAdapter()}
      credentialStore={credentialStore} initialLocale="zh-CN" pairingSuccessDelayMs={0}
      locationHistory={createHashHarness("#code=otc_sw_listener_throw_577").target}
      serviceWorkerContainer={throwingSw}
    />,
  );

  await waitFor(() => {
    expect(screen.queryByTestId("auth-exchanging")).toBeNull();
    expect(screen.getByTestId("board-workspace").textContent).toContain("orca-board");
  });
});
