// @vitest-environment happy-dom
import { ORPCError } from "@orpc/client";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api-client.ts";
import { createBrowserCredentialStore, type StorageLike } from "../../pairing/shell/auth.ts";
import { writeTokenToIndexedDb, type IndexedDbFactoryLike } from "../../pairing/shell/indexed-db-credentials.ts";
import { BoardApp } from "../../BoardApp.tsx";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function createSimpleIndexedDb(): IndexedDbFactoryLike {
  const bucket = new Map<string, string>();
  return {
    open() {
      const upgrade: Array<() => void> = [];
      const ok: Array<() => void> = [];
      queueMicrotask(() => {
        for (const fn of upgrade) fn();
        for (const fn of ok) fn();
      });
      return {
        error: null,
        result: {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({}),
          close: () => undefined,
          transaction: () => {
            const complete: Array<() => void> = [];
            const fireComplete = (): void => {
              queueMicrotask(() => {
                for (const fn of complete) fn();
              });
            };
            return {
              error: null,
              addEventListener: (t, fn) => {
                if (t === "complete") complete.push(fn);
              },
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

afterEach(() => {
  cleanup();
});

it("clears stored credentials and memory on 401 UNAUTHORIZED and never resurrects after failed code exchange", async () => {
  const idb = createSimpleIndexedDb();
  await writeTokenToIndexedDb(idb, "tok-revoked");
  const credentialStore = createBrowserCredentialStore({
    storage: createMemoryStorage(),
    indexedDb: idb,
    storageManager: null,
  });
  const hashListeners = new Set<() => void>();
  const locState = { pathname: "/", search: "", hash: "" };
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ defined: true, code: "INVALID_ONE_TIME_CODE", status: 401, message: "INVALID_ONE_TIME_CODE" }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      ),
  });

  render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      locationHistory={{
        location: locState,
        history: { replaceState: () => { locState.hash = ""; } },
        addEventListener: (...args) => { hashListeners.add(args[1]); },
        removeEventListener: (...args) => { hashListeners.delete(args[1]); },
      }}
      eventStreamAdapter={{
        subscribeEvents: () =>
          Promise.reject(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" })),
      }}
    />,
  );
  await waitFor(() => {
    expect(screen.getByTestId("error-banner")).toBeTruthy();
  });
  expect(credentialStore.read()).toBeNull();

  locState.hash = "#code=otc_bad_retry";
  for (const fn of hashListeners) fn();

  await waitFor(() => {
    expect(screen.getByTestId("error-banner").textContent).toContain("一次性码无效或已过期。");
  });
  expect(credentialStore.read()).toBeNull();
  expect(screen.getByTestId("auth-required")).toBeTruthy();
});

it("triggers reload callback on 426 CONTRACT_VERSION_MISMATCH", async () => {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-valid");
  let reloadCount = 0;
  render(
    <BoardApp
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      onReload={() => {
        reloadCount += 1;
      }}
      locationHistory={{
        location: { pathname: "/", search: "", hash: "" },
        history: { replaceState: () => undefined },
      }}
      eventStreamAdapter={{
        subscribeEvents: () =>
          Promise.reject(
            new ORPCError("CONTRACT_VERSION_MISMATCH", {
              status: 426,
              message: "CONTRACT_VERSION_MISMATCH",
            }),
          ),
      }}
    />,
  );
  await waitFor(() => {
    expect(reloadCount).toBe(1);
  });
  expect(screen.getByText("后台已更新，正在刷新看板以同步版本。")).toBeTruthy();
});

it("preserves INVALID_ONE_TIME_CODE banner when hydrate() unexpectedly rejects, and surfaces standalone hydrate errors", async () => {
  const failingHydrateStore = {
    read: () => null,
    write: () => undefined,
    clear: () => undefined,
    hydrate: () => Promise.reject(new Error("Unexpected IDB failure")),
  };
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => null,
    fetch: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ defined: true, code: "INVALID_ONE_TIME_CODE", status: 401, message: "INVALID_ONE_TIME_CODE" }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      ),
  });
  const view = render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={failingHydrateStore}
      initialLocale="zh-CN"
      locationHistory={{
        location: { pathname: "/", search: "", hash: "#code=otc_expired_test" },
        history: { replaceState: () => undefined },
      }}
    />,
  );

  await waitFor(() => {
    expect(screen.getByTestId("error-banner").textContent).toContain("一次性码无效或已过期。");
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(screen.getByTestId("error-banner").textContent).toContain("一次性码无效或已过期。");
  view.unmount();

  render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={failingHydrateStore}
      initialLocale="zh-CN"
      locationHistory={{
        location: { pathname: "/", search: "", hash: "" },
        history: { replaceState: () => undefined },
      }}
    />,
  );
  await waitFor(() => {
    expect(screen.getByTestId("error-banner").textContent).toContain("内部发生未预期错误。");
  });
});
