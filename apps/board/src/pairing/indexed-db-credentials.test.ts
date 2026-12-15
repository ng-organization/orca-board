import { expect, it } from "vitest";
import {
  OWNER_TOKEN_STORAGE_KEY,
  createBrowserCredentialStore,
  type BrowserCredentialStoreOptions,
  type StorageLike,
} from "./auth.ts";
import {
  CREDENTIAL_DB_NAME,
  CREDENTIAL_DB_VERSION,
  CREDENTIAL_RECORD_KEY,
  CREDENTIAL_STORE_NAME,
  deleteTokenFromIndexedDb,
  readTokenFromIndexedDb,
  requestPersistentStorage,
  writeTokenToIndexedDb,
  type IndexedDbDatabaseLike,
  type IndexedDbFactoryLike,
  type IndexedDbObjectStoreLike,
  type IndexedDbOpenRequestLike,
  type IndexedDbReadOutcome,
  type IndexedDbRequestLike,
  type IndexedDbStoreNamesLike,
  type IndexedDbTransactionLike,
  type IndexedDbWriteOutcome,
  type PersistentStorageLike,
} from "./indexed-db-credentials.ts";

function createMemoryStorage(): StorageLike {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

type FakeIdbMode = "works" | "open-request-fails" | "open-throws";

interface FakeIdbHarness {
  readonly factory: IndexedDbFactoryLike;
  readonly stores: Map<string, Map<string, string>>;
  openAttempts(): number;
  flush(): Promise<void>;
}

function makeFakeRequest(result: unknown, onSuccess?: () => void): IndexedDbRequestLike {
  const successListeners: Array<() => void> = [];
  queueMicrotask(() => {
    onSuccess?.();
    for (const fn of successListeners) fn();
  });
  return {
    result,
    error: null,
    addEventListener(type, listener) {
      if (type === "success") successListeners.push(listener);
    },
  };
}

function makeFakeTransaction(bucket: Map<string, string>): IndexedDbTransactionLike {
  const completeListeners: Array<() => void> = [];
  const fireComplete = (): void => {
    queueMicrotask(() => {
      for (const fn of completeListeners) fn();
    });
  };
  const objectStore: IndexedDbObjectStoreLike = {
    get: (key) => makeFakeRequest(bucket.get(key)),
    put: (value, key = CREDENTIAL_RECORD_KEY) =>
      makeFakeRequest(key, () => {
        bucket.set(key, value);
        fireComplete();
      }),
    delete: (key) =>
      makeFakeRequest(undefined, () => {
        bucket.delete(key);
        fireComplete();
      }),
  };
  return {
    error: null,
    objectStore: () => objectStore,
    addEventListener(type, listener) {
      if (type === "complete") completeListeners.push(listener);
    },
  };
}

function makeFakeDatabase(
  stores: Map<string, Map<string, string>>,
  abortedUpgrade: boolean,
): IndexedDbDatabaseLike {
  const objectStoreNames: IndexedDbStoreNamesLike = {
    contains: (name) => stores.has(name),
  };
  return {
    objectStoreNames,
    createObjectStore(name) {
      if (abortedUpgrade) throw new Error("TransactionInactiveError");
      if (!stores.has(name)) stores.set(name, new Map());
      return {};
    },
    transaction(storeName) {
      const bucket = stores.get(storeName);
      if (bucket === undefined) throw new Error(`NotFoundError: ${storeName}`);
      return makeFakeTransaction(bucket);
    },
    close() {
      // closed
    },
  };
}

function createFakeIndexedDb(mode: FakeIdbMode = "works"): FakeIdbHarness {
  const stores = new Map<string, Map<string, string>>();
  let attempts = 0;
  const factory: IndexedDbFactoryLike = {
    open(name, version): IndexedDbOpenRequestLike {
      attempts += 1;
      expect(name).toBe(CREDENTIAL_DB_NAME);
      expect(version).toBe(CREDENTIAL_DB_VERSION);
      if (mode === "open-throws") {
        throw new Error("InvalidStateError: IndexedDB cannot be opened");
      }
      const aborted = mode === "open-request-fails";
      const db = makeFakeDatabase(stores, aborted);
      const listeners: {
        readonly upgrade: Array<() => void>;
        readonly ok: Array<() => void>;
        readonly err: Array<() => void>;
      } = { upgrade: [], ok: [], err: [] };
      queueMicrotask(() => {
        if (aborted || !stores.has(CREDENTIAL_STORE_NAME)) {
          for (const fn of listeners.upgrade) fn();
        }
        for (const fn of aborted ? listeners.err : listeners.ok) fn();
      });
      return {
        result: db,
        error: aborted ? new Error("AbortError") : null,
        addEventListener(type, listener) {
          if (type === "upgradeneeded") listeners.upgrade.push(listener);
          else if (type === "success") listeners.ok.push(listener);
          else if (type === "error") listeners.err.push(listener);
        },
      };
    },
  };
  return {
    factory,
    stores,
    openAttempts: () => attempts,
    async flush(): Promise<void> {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    },
  };
}

it("reads, writes, and deletes raw credential strings directly via IndexedDB helpers", async () => {
  const idb = createFakeIndexedDb("works");
  const initial: IndexedDbReadOutcome = await readTokenFromIndexedDb(idb.factory);
  expect(initial).toEqual({ ok: true, token: null });

  const written: IndexedDbWriteOutcome = await writeTokenToIndexedDb(idb.factory, "tok-raw-1");
  expect(written).toEqual({ ok: true });
  expect(await readTokenFromIndexedDb(idb.factory)).toEqual({ ok: true, token: "tok-raw-1" });

  expect(await deleteTokenFromIndexedDb(idb.factory)).toEqual({ ok: true });
  expect(await readTokenFromIndexedDb(idb.factory)).toEqual({ ok: true, token: null });
  expect(await requestPersistentStorage(null)).toEqual({ ok: true, persisted: false });
});

it("stores credentials in IndexedDB only, requests persistent storage, and clears cleanly", async () => {
  const storage = createMemoryStorage();
  const idb = createFakeIndexedDb("works");
  let persistCalls = 0;
  const storageManager: PersistentStorageLike = {
    persisted: () => Promise.resolve(false),
    persist: () => {
      persistCalls += 1;
      return Promise.resolve(true);
    },
  };
  const opts: BrowserCredentialStoreOptions = {
    storage,
    indexedDb: idb.factory,
    storageManager,
  };
  const store = createBrowserCredentialStore(opts);
  store.write("tok-idb-primary");
  expect(store.read()).toBe("tok-idb-primary");
  await idb.flush();

  expect(storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBeNull();
  expect(idb.stores.get(CREDENTIAL_STORE_NAME)?.get(CREDENTIAL_RECORD_KEY)).toBe("tok-idb-primary");
  expect(idb.stores.get(CREDENTIAL_STORE_NAME)?.size).toBe(1);
  expect(persistCalls).toBe(1);

  const reloaded = createBrowserCredentialStore(opts);
  expect(await reloaded.hydrate?.()).toBe("tok-idb-primary");
  reloaded.clear();
  await idb.flush();
  expect(reloaded.read()).toBeNull();
  expect(idb.stores.get(CREDENTIAL_STORE_NAME)?.size).toBe(0);
});

it.each(["open-request-fails", "open-throws"] as const)(
  "falls back to localStorage when IndexedDB fails (%s)",
  async (brokenMode) => {
    const storage = createMemoryStorage();
    const idb = createFakeIndexedDb(brokenMode);
    const store = createBrowserCredentialStore({
      storage,
      indexedDb: idb.factory,
      storageManager: null,
    });

    expect(await store.hydrate?.()).toBeNull();
    store.write("tok-fallback-77");
    await idb.flush();

    expect(idb.openAttempts()).toBeGreaterThan(0);
    expect(storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBe("tok-fallback-77");
    expect(store.read()).toBe("tok-fallback-77");

    const reloaded = createBrowserCredentialStore({
      storage,
      indexedDb: idb.factory,
      storageManager: null,
    });
    expect(reloaded.read()).toBe("tok-fallback-77");
    expect(await reloaded.hydrate?.()).toBe("tok-fallback-77");
    expect(storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBe("tok-fallback-77");
  },
);

it("migrates legacy localStorage credential to IndexedDB and deletes the localStorage copy", async () => {
  const storage = createMemoryStorage();
  storage.setItem(OWNER_TOKEN_STORAGE_KEY, "tok-legacy-browser");
  const idb = createFakeIndexedDb("works");
  const store = createBrowserCredentialStore({
    storage,
    indexedDb: idb.factory,
    storageManager: null,
  });

  expect(store.read()).toBe("tok-legacy-browser");
  expect(await store.hydrate?.()).toBe("tok-legacy-browser");
  await idb.flush();

  expect(storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBeNull();
  expect(idb.stores.get(CREDENTIAL_STORE_NAME)?.get(CREDENTIAL_RECORD_KEY)).toBe("tok-legacy-browser");
});

it("invalidates cached hydration promise on clear() and write() so stale tokens never resurrect", async () => {
  const storage = createMemoryStorage();
  const idb = createFakeIndexedDb("works");
  await writeTokenToIndexedDb(idb.factory, "tok-initial-revoked");
  const store = createBrowserCredentialStore({ storage, indexedDb: idb.factory, storageManager: null });

  expect(await store.hydrate?.()).toBe("tok-initial-revoked");

  store.clear();
  expect(store.read()).toBeNull();
  expect(await store.hydrate?.()).toBeNull();
  await idb.flush();
  expect(idb.stores.get(CREDENTIAL_STORE_NAME)?.get(CREDENTIAL_RECORD_KEY)).toBeUndefined();

  store.write("tok-repaired-v2");
  expect(store.read()).toBe("tok-repaired-v2");
  expect(await store.hydrate?.()).toBe("tok-repaired-v2");
  await idb.flush();
  expect(idb.stores.get(CREDENTIAL_STORE_NAME)?.get(CREDENTIAL_RECORD_KEY)).toBe("tok-repaired-v2");

  const racingStore = createBrowserCredentialStore({ storage, indexedDb: idb.factory, storageManager: null });
  const inFlightHydrate = racingStore.hydrate?.();
  racingStore.clear();
  expect(await inFlightHydrate).toBeNull();
  expect(await racingStore.hydrate?.()).toBeNull();
});

it("prefers newer localStorage fallback token T2 over stale IndexedDB token T1 upon recovery", async () => {
  const storage = createMemoryStorage();
  const idb = createFakeIndexedDb("works");
  await writeTokenToIndexedDb(idb.factory, "tok-stale-t1");
  storage.setItem(OWNER_TOKEN_STORAGE_KEY, "tok-newer-fallback-t2");
  const store = createBrowserCredentialStore({ storage, indexedDb: idb.factory, storageManager: null });

  expect(store.read()).toBe("tok-newer-fallback-t2");
  expect(await store.hydrate?.()).toBe("tok-newer-fallback-t2");
  await idb.flush();

  expect(store.read()).toBe("tok-newer-fallback-t2");
  expect(idb.stores.get(CREDENTIAL_STORE_NAME)?.get(CREDENTIAL_RECORD_KEY)).toBe("tok-newer-fallback-t2");
  expect(storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBeNull();
});

it("handles restricted StorageLike throwing on getItem/setItem/removeItem without hydrate rejecting", async () => {
  const blocked = (): never => {
    throw new Error("SecurityError: storage blocked");
  };
  const restrictedStorage: StorageLike = { getItem: blocked, setItem: blocked, removeItem: blocked };
  const brokenIdb = createFakeIndexedDb("open-throws");
  const store = createBrowserCredentialStore({
    storage: restrictedStorage,
    indexedDb: brokenIdb.factory,
    storageManager: null,
  });

  expect(store.read()).toBeNull();
  expect(await store.hydrate?.()).toBeNull();
  store.write("tok-in-memory-only");
  expect(store.read()).toBe("tok-in-memory-only");
  expect(await store.hydrate?.()).toBe("tok-in-memory-only");
  store.clear();
  expect(store.read()).toBeNull();
  expect(await store.hydrate?.()).toBeNull();
});
