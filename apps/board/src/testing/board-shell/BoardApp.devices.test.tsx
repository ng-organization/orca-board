// @vitest-environment happy-dom
import { ORPCError } from "@orpc/client";
import type { Segment5BoardEvent } from "@orca-board/contract";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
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

const SAMPLE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const SERVER_TIME = "2026-12-15T12:00:00.000Z";
const VALID_TOKEN = `orca_${"e".repeat(43)}`;
const FRESH_PAIRED_TOKEN = `orca_${"f".repeat(43)}`;
const SELF_ID = "dev:0194b8c2a1f00099";
const FRESH_DEVICE_ID = "dev:0194b8c2a1f00105";
const LATE_DELETE_STATUSES: readonly (200 | 401)[] = [200, 401];

afterEach(() => {
  cleanup();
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

  toAdapter(isRevoked: () => boolean): EventStreamAdapter {
    return {
      subscribeEvents: (...args) => {
        const signal = args[1].signal;
        if (isRevoked()) {
          return Promise.reject(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
        }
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

function buildSelfRevokeDeleteResponse(status: 200 | 401): Response {
  const payload = status === 200
    ? { deviceId: SELF_ID, revokedAt: SERVER_TIME }
    : { defined: true, code: "UNAUTHORIZED", status: 401, message: "UNAUTHORIZED" };
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeSelfRevokeFetch(params: {
  readonly sse: RevokableSseStream;
  readonly onRevokeInitialToken: () => void;
  readonly deferDelete: boolean;
  readonly setDeleteResolver: (fn: (status: 200 | 401) => void) => void;
}): typeof globalThis.fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (path === "/api/questions") {
      return Promise.resolve(new Response(
        JSON.stringify({ serverTime: SERVER_TIME, totalCount: 0, questions: [], groups: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
    }
    if (req.method === "POST" && path === "/api/pairing/exchange") {
      return Promise.resolve(new Response(JSON.stringify({
        token: FRESH_PAIRED_TOKEN, tokenType: "Bearer", identity: { kind: "owner" }, expiresAt: null,
        device: { id: FRESH_DEVICE_ID, name: "Re-paired Mac", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
      }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (req.method === "GET" && path === "/api/devices") {
      return Promise.resolve(new Response(JSON.stringify({
        serverTime: SERVER_TIME, currentDeviceId: SELF_ID,
        devices: [
          { id: SELF_ID, name: "This MacBook", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
          { id: "dev:0194b8c2a1f00088", name: "Keep Desktop", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (req.method === "DELETE" && path === `/api/devices/${SELF_ID}`) {
      params.onRevokeInitialToken();
      params.sse.triggerUnauthorized();
      if (!params.deferDelete) return Promise.resolve(buildSelfRevokeDeleteResponse(200));
      return new Promise((resolve) => {
        params.setDeleteResolver((status) => { resolve(buildSelfRevokeDeleteResponse(status)); });
      });
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}

async function mountDevicesAppHarness(deferDelete: boolean) {
  const user = userEvent.setup();
  const storage = createMemoryStorage();
  const indexedDb = createMemoryIdb();
  await writeTokenToIndexedDb(indexedDb, VALID_TOKEN);
  const rawStore = createBrowserCredentialStore({ storage, indexedDb, storageManager: null });
  let clearCount = 0;
  const credentialStore: CredentialStore = {
    read: () => rawStore.read(),
    write: (token) => { rawStore.write(token); },
    clear: () => { clearCount += 1; rawStore.clear(); },
    hydrate: () => (rawStore.hydrate !== undefined ? rawStore.hydrate() : Promise.resolve(null)),
  };
  credentialStore.write(VALID_TOKEN);
  storage.setItem(OWNER_TOKEN_STORAGE_KEY, VALID_TOKEN);

  let initialRevoked = false;
  let resolveDelete: (status: 200 | 401) => void = () => undefined;
  const sse = new RevokableSseStream();
  const apiBundle = createBoardApiClient({
    baseUrl: SAMPLE_ORIGIN,
    getToken: () => credentialStore.read(),
    fetch: makeSelfRevokeFetch({
      sse, deferDelete,
      onRevokeInitialToken: () => { initialRevoked = true; },
      setDeleteResolver: (fn) => { resolveDelete = fn; },
    }),
  });

  render(
    <BoardApp
      baseUrl={SAMPLE_ORIGIN} apiBundle={apiBundle} serviceWorkerContainer={null}
      eventStreamAdapter={sse.toAdapter(() => initialRevoked && credentialStore.read() === VALID_TOKEN)}
      credentialStore={credentialStore} initialLocale="zh-CN" now={() => Date.parse(SERVER_TIME)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  return { user, storage, indexedDb, credentialStore, getClearCount: () => clearCount, settleDelete: (s: 200 | 401) => { resolveDelete(s); } };
}

describe("BoardApp devices navigation & self-revoke (#573)", () => {
  it("opens devices page, navigates back, and cleanly wipes credentials + memory on self-revoke", async () => {
    const harness = await mountDevicesAppHarness(false);

    await screen.findByTestId("sidebar-project-list");
    await harness.user.click(screen.getByRole("button", { name: /^设备$/u }));
    await screen.findByText("This MacBook");

    await harness.user.click(screen.getByRole("button", { name: /返回看板/u }));
    expect(screen.queryByTestId("devices-view")).toBeNull();
    expect(screen.getByTestId("sidebar-project-list")).toBeTruthy();

    await harness.user.click(screen.getByRole("button", { name: /^设备$/u }));
    const selfRow = await screen.findByTestId(`device-row-${SELF_ID}`);
    await harness.user.click(within(selfRow).getByRole("button", { name: /撤/u }));
    await harness.user.click(within(selfRow).getByRole("button", { name: /确认/u }));

    await screen.findByRole("textbox", { name: /短码/u });
    expect(screen.queryByTestId("error-banner")).toBeNull();
    const mainText = screen.getByRole("main").textContent;
    expect(mainText).not.toContain("claude-coder");
    expect(mainText).not.toContain("Keep Desktop");
    expect(harness.credentialStore.read()).toBeNull();
    expect(harness.storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBeNull();
    await waitFor(async () => {
      expect(await readTokenFromIndexedDb(harness.indexedDb)).toEqual({ ok: true, token: null });
    });
  });
});

describe("BoardApp self-revoke SSE 401 race guards (#573)", () => {
  it("invokes credentialStore.clear only once when SSE 401 arrives before self-revoke DELETE 200", async () => {
    const harness = await mountDevicesAppHarness(true);
    await screen.findByTestId("sidebar-project-list");
    await harness.user.click(screen.getByRole("button", { name: /^设备$/u }));
    const selfRow = await screen.findByTestId(`device-row-${SELF_ID}`);
    await harness.user.click(within(selfRow).getByRole("button", { name: /撤/u }));
    await harness.user.click(within(selfRow).getByRole("button", { name: /确认/u }));

    await screen.findByRole("textbox", { name: /短码/u });
    expect(screen.queryByTestId("error-banner")).toBeNull();
    expect(harness.getClearCount()).toBe(1);

    await act(async () => {
      harness.settleDelete(200);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harness.getClearCount()).toBe(1);
    expect(screen.queryByTestId("error-banner")).toBeNull();
  });

  it("never wipes a newly paired session when delayed self-revoke DELETE 200 or 401 arrives late", async () => {
    for (const lateStatus of LATE_DELETE_STATUSES) {
      cleanup();
      const harness = await mountDevicesAppHarness(true);
      await screen.findByTestId("sidebar-project-list");
      await harness.user.click(screen.getByRole("button", { name: /^设备$/u }));
      const selfRow = await screen.findByTestId(`device-row-${SELF_ID}`);
      await harness.user.click(within(selfRow).getByRole("button", { name: /撤/u }));
      await harness.user.click(within(selfRow).getByRole("button", { name: /确认/u }));

      const shortCodeInput = await screen.findByRole("textbox", { name: /短码/u });
      expect(harness.getClearCount()).toBe(1);
      await harness.user.type(shortCodeInput, "W4HS-9K2M{Enter}");
      await screen.findByTestId("sidebar-project-list");
      expect(harness.credentialStore.read()).toBe(FRESH_PAIRED_TOKEN);

      await act(async () => {
        harness.settleDelete(lateStatus);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(harness.getClearCount()).toBe(1);
      expect(harness.credentialStore.read()).toBe(FRESH_PAIRED_TOKEN);
      expect(screen.getByTestId("sidebar-project-list")).toBeTruthy();
      expect(screen.queryByTestId("error-banner")).toBeNull();
    }
  });
});
