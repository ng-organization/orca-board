// @vitest-environment happy-dom
import { ORPCError } from "@orpc/client";
import type { Segment5BoardEvent } from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import type { EventStreamAdapter } from "../../agents/event-stream.ts";
import { OWNER_TOKEN_STORAGE_KEY, createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import {
  readTokenFromIndexedDb,
  writeTokenToIndexedDb,
  type IndexedDbDatabaseLike,
  type IndexedDbFactoryLike,
  type IndexedDbOpenRequestLike,
  type IndexedDbRequestLike,
} from "../../pairing/shell/indexed-db-credentials.ts";
import { createBoardApiClient } from "../../shared/api-client.ts";
import {
  createMemoryStorage,
  makeSeg3BoardSnapshot,
} from "../conversation/board-conversation-test-fixture.ts";

const SAMPLE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const SERVER_TIME = "2026-12-15T12:00:00.000Z";
const VALID_TOKEN = `orca_${"e".repeat(43)}`;
const SELF_ID = "dev:0194b8c2a1f00099";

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

function makeSelfRevokeFetch(sse: RevokableSseStream, onRevoke: () => void): typeof globalThis.fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (path === "/api/questions") {
      return Promise.resolve(
        new Response(JSON.stringify({ serverTime: SERVER_TIME, totalCount: 0, questions: [], groups: [] }), {
          status: 200, headers: { "content-type": "application/json" },
        }),
      );
    }
    if (req.method === "GET" && path === "/api/devices") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            serverTime: SERVER_TIME,
            currentDeviceId: SELF_ID,
            devices: [
              { id: SELF_ID, name: "This MacBook", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
              { id: "dev:0194b8c2a1f00088", name: "Keep Desktop", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (req.method === "DELETE" && path === `/api/devices/${SELF_ID}`) {
      onRevoke();
      sse.triggerUnauthorized();
      return Promise.resolve(
        new Response(JSON.stringify({ deviceId: SELF_ID, revokedAt: SERVER_TIME }), {
          status: 200, headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}

describe("BoardApp devices integration (#573)", () => {
  it("opens devices page, navigates back, and cleanly wipes credentials + memory on self-revoke", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    const indexedDb = createMemoryIdb();
    await writeTokenToIndexedDb(indexedDb, VALID_TOKEN);
    const credentialStore = createBrowserCredentialStore({ storage, indexedDb, storageManager: null });
    credentialStore.write(VALID_TOKEN);
    storage.setItem(OWNER_TOKEN_STORAGE_KEY, VALID_TOKEN);

    let revoked = false;
    const sse = new RevokableSseStream();
    const apiBundle = createBoardApiClient({
      baseUrl: SAMPLE_ORIGIN,
      getToken: () => credentialStore.read(),
      fetch: makeSelfRevokeFetch(sse, () => { revoked = true; }),
    });

    render(
      <BoardApp
        baseUrl={SAMPLE_ORIGIN} apiBundle={apiBundle}
        eventStreamAdapter={sse.toAdapter(() => revoked)} credentialStore={credentialStore}
        initialLocale="zh-CN" now={() => Date.parse(SERVER_TIME)}
        locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
      />,
    );

    await screen.findByTestId("project-list");
    await user.click(screen.getByRole("button", { name: /^设备$/u }));
    await screen.findByText("This MacBook");

    await user.click(screen.getByRole("button", { name: /返回看板/u }));
    expect(screen.queryByTestId("devices-view")).toBeNull();
    expect(screen.getByTestId("project-list")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /^设备$/u }));
    const selfRow = await screen.findByTestId(`device-row-${SELF_ID}`);
    await user.click(within(selfRow).getByRole("button", { name: /撤/u }));
    await user.click(within(selfRow).getByRole("button", { name: /确认/u }));

    await screen.findByRole("textbox", { name: /短码/u });
    expect(screen.queryByTestId("error-banner")).toBeNull();
    const mainText = screen.getByRole("main").textContent;
    expect(mainText).not.toContain("claude-coder");
    expect(mainText).not.toContain("Keep Desktop");
    expect(credentialStore.read()).toBeNull();
    expect(storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBeNull();
    await waitFor(async () => {
      expect(await readTokenFromIndexedDb(indexedDb)).toEqual({ ok: true, token: null });
    });
  });
});
