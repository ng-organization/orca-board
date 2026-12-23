// @vitest-environment happy-dom
import { ORPCError } from "@orpc/client";
import type { Segment5BoardEvent } from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import {
  OWNER_TOKEN_STORAGE_KEY,
  createBrowserCredentialStore,
  type CredentialStore,
} from "../../pairing/shell/auth.ts";
import {
  readTokenFromIndexedDb,
  writeTokenToIndexedDb,
  type IndexedDbDatabaseLike,
  type IndexedDbFactoryLike,
  type IndexedDbOpenRequestLike,
  type IndexedDbRequestLike,
} from "../../pairing/shell/indexed-db-credentials.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  createMemoryStorage,
  makeSeg3BoardSnapshot,
} from "../conversation/board-conversation-test-fixture.ts";
import { backToBoardList, openBoardPage, openMoreMenu, switchBoardLocale } from "../sidebar-tabs/open-board-page-test-fixture.ts";

const SAMPLE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const SERVER_TIME = "2026-12-15T12:00:00.000Z";
const VALID_TOKEN = `orca_${"e".repeat(43)}`;
const SELF_ID = "dev:0194b8c2a1f00099";
const PEER_ID = "dev:0194b8c2a1f00088";

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 844 }]);
}

afterEach(() => {
  cleanup();
  setViewportWidth(1024);
});

function makeStoreIdbReq(result: unknown, onDone?: () => void): IndexedDbRequestLike {
  const ok: Array<() => void> = [];
  queueMicrotask(() => {
    for (const fn of ok) fn();
    onDone?.();
  });
  return {
    result,
    error: null,
    addEventListener: (type, fn) => {
      if (type === "success") ok.push(fn);
    },
  };
}

function createMemoryIdb(): IndexedDbFactoryLike {
  const bucket = new Map<string, string>();
  const db: IndexedDbDatabaseLike = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    close: () => undefined,
    transaction: () => {
      const complete: Array<() => void> = [];
      const done = (): void => { queueMicrotask(() => { for (const fn of complete) fn(); }); };
      return {
        error: null,
        addEventListener: (type, fn) => { if (type === "complete") complete.push(fn); },
        objectStore: () => ({
          get: (key) => makeStoreIdbReq(bucket.get(key)),
          put: (val, key = "device-token") => { bucket.set(key, val); return makeStoreIdbReq(key, done); },
          delete: (key) => { bucket.delete(key); return makeStoreIdbReq(undefined, done); },
        }),
      };
    },
  };
  return {
    open(): IndexedDbOpenRequestLike {
      const ok: Array<() => void> = [];
      queueMicrotask(() => { for (const fn of ok) fn(); });
      return {
        result: db,
        error: null,
        addEventListener: (type, fn) => { if (type === "success") ok.push(fn); },
      };
    },
  };
}

class RevokableSseStream {
  private rejectNext: ((err: unknown) => void) | null = null;

  triggerUnauthorized(): void {
    const reject = this.rejectNext;
    this.rejectNext = null;
    reject?.(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
  }

  toAdapter(): EventStreamAdapter {
    return {
      subscribeEvents: (...args) => {
        const signal = args[1].signal;
        let sentInitial = false;
        const iterable: AsyncIterable<Segment5BoardEvent> = {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              if (!sentInitial) {
                sentInitial = true;
                return Promise.resolve({ done: false, value: makeSeg3BoardSnapshot() });
              }
              return new Promise((resolve, reject) => {
                this.rejectNext = reject;
                signal.addEventListener("abort", () => {
                  this.rejectNext = null;
                  resolve({ done: true, value: undefined });
                }, { once: true });
              });
            },
          }),
        };
        return Promise.resolve(iterable);
      },
    };
  }
}

function makeDevicesFetch(deleteCalls: string[]): typeof globalThis.fetch {
  let devices = [
    { id: SELF_ID, name: "This MacBook", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
    { id: PEER_ID, name: "Keep Desktop", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
  ];
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (path === "/api/questions") {
      return Promise.resolve(new Response(
        JSON.stringify({ serverTime: SERVER_TIME, totalCount: 0, questions: [], groups: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
    }
    if (req.method === "GET" && path === "/api/devices") {
      return Promise.resolve(new Response(JSON.stringify({
        serverTime: SERVER_TIME, currentDeviceId: SELF_ID, devices,
      }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (req.method === "DELETE" && path.startsWith("/api/devices/")) {
      const targetId = path.slice("/api/devices/".length);
      deleteCalls.push(targetId);
      devices = devices.filter((d) => d.id !== targetId);
      return Promise.resolve(new Response(JSON.stringify({ deviceId: targetId, revokedAt: SERVER_TIME }), {
        status: 200, headers: { "content-type": "application/json" },
      }));
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}

async function mountDevicesAppHarness(viewportWidth = 1280) {
  setViewportWidth(viewportWidth);
  const user = userEvent.setup();
  const storage = createMemoryStorage();
  const indexedDb = createMemoryIdb();
  await writeTokenToIndexedDb(indexedDb, VALID_TOKEN);
  const rawStore = createBrowserCredentialStore({ storage, indexedDb, storageManager: null });
  const credentialStore: CredentialStore = {
    read: () => rawStore.read(),
    write: (token) => { rawStore.write(token); },
    clear: () => { rawStore.clear(); },
    hydrate: () => (rawStore.hydrate !== undefined ? rawStore.hydrate() : Promise.resolve(null)),
  };
  credentialStore.write(VALID_TOKEN);
  storage.setItem(OWNER_TOKEN_STORAGE_KEY, VALID_TOKEN);

  const deleteCalls: string[] = [];
  const sse = new RevokableSseStream();
  const apiBundle = createBoardApiClient({
    baseUrl: SAMPLE_ORIGIN,
    getToken: () => credentialStore.read(),
    fetch: makeDevicesFetch(deleteCalls),
  });

  render(
    <BoardApp
      baseUrl={SAMPLE_ORIGIN} apiBundle={apiBundle} serviceWorkerContainer={null}
      eventStreamAdapter={sse.toAdapter()} pairingSuccessDelayMs={0}
      credentialStore={credentialStore} initialLocale="zh-CN" now={() => Date.parse(SERVER_TIME)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  return { user, storage, indexedDb, credentialStore, deleteCalls, sse };
}

it("toggles devices page on desktop without back/drawer buttons, omits self revoke, revokes peer via AlertDialog, and wipes on external 401", async () => {
  const harness = await mountDevicesAppHarness(1280);

  await screen.findByTestId("sidebar-project-list");
  await openBoardPage((el) => harness.user.click(el), "devices");
  await screen.findByText("This MacBook");
  expect(screen.queryByTestId("devices-back-button")).toBeNull();
  expect(screen.queryByTestId("mobile-drawer-trigger")).toBeNull();

  await backToBoardList((el) => harness.user.click(el));
  expect(screen.queryByTestId("devices-view")).toBeNull();
  expect(screen.getByTestId("sidebar-project-list")).toBeTruthy();

  await openBoardPage((el) => harness.user.click(el), "devices");
  const selfRow = await screen.findByTestId(`device-row-${SELF_ID}`);
  expect(selfRow.textContent).toContain("本机");
  expect(within(selfRow).queryByRole("button", { name: /撤/u })).toBeNull();

  const peerRow = screen.getByTestId(`device-row-${PEER_ID}`);
  await harness.user.click(within(peerRow).getByRole("button", { name: /撤掉/u }));
  const dialog = await screen.findByRole("alertdialog");
  await harness.user.click(within(dialog).getByRole("button", { name: /确认撤掉/u }));

  await waitFor(() => {
    expect(harness.deleteCalls).toEqual([PEER_ID]);
    expect(screen.queryByText("Keep Desktop")).toBeNull();
  });
  expect(harness.credentialStore.read()).toBe(VALID_TOKEN);

  harness.sse.triggerUnauthorized();
  await screen.findByRole("textbox", { name: /短码/u });
  expect(screen.getByTestId("error-banner")).toBeTruthy();
  expect(harness.credentialStore.read()).toBeNull();
  expect(harness.storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBeNull();
  await waitFor(async () => {
    expect(await readTokenFromIndexedDb(harness.indexedDb)).toEqual({ ok: true, token: null });
  });
});

it("shows no hamburger on the mobile devices page and navigates back to the list via the bottom bar", async () => {
  const harness = await mountDevicesAppHarness(390);

  await screen.findByTestId("project-list");
  await openBoardPage((el) => harness.user.click(el), "devices");
  await screen.findByText("This MacBook");
  expect(screen.queryByTestId("devices-back-button")).toBeNull();

  expect(screen.queryByTestId("mobile-drawer-trigger")).toBeNull();
  expect(screen.getAllByTestId("sidebar-bottom-entries")).toHaveLength(1);
  await backToBoardList((el) => harness.user.click(el));

  await waitFor(() => {
    expect(screen.queryByTestId("devices-view")).toBeNull();
    expect(screen.getByTestId("project-list")).toBeTruthy();
  });
});

it("keeps bottom entries visible on desktop while snapshot is loading so owner can toggle locale or exit back to loading view", async () => {
  setViewportWidth(1280);
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write(VALID_TOKEN);
  const apiBundle = createBoardApiClient({
    baseUrl: SAMPLE_ORIGIN, getToken: () => credentialStore.read(), fetch: makeDevicesFetch([]),
  });
  const pendingStreamAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => {
      const signal = args[1].signal;
      return Promise.resolve({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<Segment5BoardEvent>>((resolve) => {
            signal.addEventListener("abort", () => { resolve({ done: true, value: undefined }); }, { once: true });
          }),
        }),
      });
    },
  };
  render(
    <BoardApp
      baseUrl={SAMPLE_ORIGIN} apiBundle={apiBundle} serviceWorkerContainer={null}
      eventStreamAdapter={pendingStreamAdapter} credentialStore={credentialStore}
      initialLocale="zh-CN" now={() => Date.parse(SERVER_TIME)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  expect(screen.getByTestId("board-loading")).toBeTruthy();
  const devicesView = await openBoardPage((el) => user.click(el), "devices");
  await screen.findByText("This MacBook");
  expect(devicesView.closest(".board-detail-stage")).toBeNull();
  expect(screen.getAllByTestId("sidebar-bottom-entries")).toHaveLength(1);
  expect(screen.getByTestId("more-open-button").getAttribute("aria-pressed")).toBe("true");

  await switchBoardLocale((el) => user.click(el));
  expect(screen.getByTestId(`device-row-${SELF_ID}`).textContent).toContain("This device");
  await openMoreMenu((el) => user.click(el));
  expect(screen.getByTestId("devices-open-button").textContent).toContain("Devices");

  await backToBoardList((el) => user.click(el));
  expect(screen.queryByTestId("devices-view")).toBeNull();
  expect(screen.getByTestId("board-loading").textContent).toMatch(/loading/iu);
});
