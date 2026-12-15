import {
  deleteTokenFromIndexedDb,
  readTokenFromIndexedDb,
  requestPersistentStorage,
  writeTokenToIndexedDb,
  type IndexedDbFactoryLike,
  type PersistentStorageLike,
} from "./indexed-db-credentials.ts";

export interface CredentialStore {
  read(): string | null;
  write(token: string): void;
  clear(): void;
  hydrate?(): Promise<string | null>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface BrowserCredentialStoreOptions {
  readonly storage?: StorageLike | null;
  readonly indexedDb?: IndexedDbFactoryLike | null;
  readonly storageManager?: PersistentStorageLike | null;
}

export interface LocationHistoryLike {
  readonly location: {
    readonly pathname: string;
    readonly search: string;
    readonly hash: string;
  };
  readonly history: {
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  };
  readonly addEventListener?: (
    type: "hashchange",
    listener: () => void,
  ) => void;
  readonly removeEventListener?: (
    type: "hashchange",
    listener: () => void,
  ) => void;
}

export const OWNER_TOKEN_STORAGE_KEY = "orca-board.owner-token";

function isStorageLike(
  arg: StorageLike | BrowserCredentialStoreOptions,
): arg is StorageLike {
  return "getItem" in arg && typeof arg.getItem === "function";
}

function tryReadWindowLocalStorage():
  | { readonly ok: true; readonly storage: StorageLike }
  | { readonly ok: false; readonly reason: string } {
  if (typeof window === "undefined") {
    return { ok: false, reason: "no_window" };
  }
  try {
    return { ok: true, storage: window.localStorage };
  } catch (err: unknown) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function resolveDefaultStorage(): StorageLike | null {
  const res = tryReadWindowLocalStorage();
  return res.ok ? res.storage : null;
}

function resolveDefaultIndexedDb(): IndexedDbFactoryLike | null {
  return typeof globalThis.indexedDB === "undefined"
    ? null
    : globalThis.indexedDB;
}

function resolveDefaultStorageManager(): PersistentStorageLike | null {
  return typeof navigator === "undefined" ||
    typeof navigator.storage === "undefined"
    ? null
    : navigator.storage;
}

function resolveStoreConfig(
  storageOrOptions?: StorageLike | BrowserCredentialStoreOptions | null,
): {
  readonly storage: StorageLike | null;
  readonly indexedDb: IndexedDbFactoryLike | null;
  readonly storageManager: PersistentStorageLike | null;
} {
  if (storageOrOptions === undefined) {
    return {
      storage: resolveDefaultStorage(),
      indexedDb: resolveDefaultIndexedDb(),
      storageManager: resolveDefaultStorageManager(),
    };
  }
  if (storageOrOptions === null || isStorageLike(storageOrOptions)) {
    return { storage: storageOrOptions, indexedDb: null, storageManager: null };
  }
  return {
    storage:
      storageOrOptions.storage !== undefined
        ? storageOrOptions.storage
        : resolveDefaultStorage(),
    indexedDb:
      storageOrOptions.indexedDb !== undefined
        ? storageOrOptions.indexedDb
        : resolveDefaultIndexedDb(),
    storageManager:
      storageOrOptions.storageManager !== undefined
        ? storageOrOptions.storageManager
        : resolveDefaultStorageManager(),
  };
}

function readLegacyStorageToken(storage: StorageLike | null): string | null {
  const raw = storage !== null ? storage.getItem(OWNER_TOKEN_STORAGE_KEY) : null;
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

interface AsyncCredentialState {
  readonly storage: StorageLike | null;
  readonly indexedDb: IndexedDbFactoryLike;
  readonly storageManager: PersistentStorageLike | null;
  cachedToken: string | null;
  mutationSeq: number;
  persistRequested: boolean;
  lastError: string | null;
  opChain: Promise<void>;
  hydrationPromise: Promise<string | null> | null;
}

function recordAsyncError(state: AsyncCredentialState, err: unknown): void {
  state.lastError = err instanceof Error ? err.message : String(err);
}

function ensurePersistentStorageOnce(state: AsyncCredentialState): void {
  if (state.persistRequested) return;
  state.persistRequested = true;
  requestPersistentStorage(state.storageManager).catch((err: unknown) => {
    recordAsyncError(state, err);
  });
}

function enqueueDbStep<T>(
  state: AsyncCredentialState,
  step: () => Promise<T>,
): Promise<T> {
  const next = state.opChain.then(step);
  state.opChain = next.then(
    () => undefined,
    (err: unknown) => {
      recordAsyncError(state, err);
    },
  );
  return next;
}

async function runHydrationPass(
  state: AsyncCredentialState,
): Promise<string | null> {
  const seqAtStart = state.mutationSeq;
  const legacyToken = readLegacyStorageToken(state.storage);
  const readRes = await readTokenFromIndexedDb(state.indexedDb);
  if (!readRes.ok) {
    state.lastError = readRes.reason;
    return state.cachedToken;
  }
  ensurePersistentStorageOnce(state);
  if (state.mutationSeq !== seqAtStart) {
    return state.cachedToken;
  }
  if (readRes.token !== null) {
    state.cachedToken = readRes.token;
    if (legacyToken !== null) state.storage?.removeItem(OWNER_TOKEN_STORAGE_KEY);
    return readRes.token;
  }
  if (legacyToken !== null) {
    const migrated = await writeTokenToIndexedDb(state.indexedDb, legacyToken);
    if (migrated.ok && state.mutationSeq === seqAtStart) {
      state.cachedToken = legacyToken;
      state.storage?.removeItem(OWNER_TOKEN_STORAGE_KEY);
    } else if (!migrated.ok) {
      state.lastError = migrated.reason;
    }
    return state.cachedToken;
  }
  return null;
}

function createIndexedDbCredentialStore(
  storage: StorageLike | null,
  indexedDb: IndexedDbFactoryLike,
  storageManager: PersistentStorageLike | null,
): CredentialStore {
  const state: AsyncCredentialState = {
    storage,
    indexedDb,
    storageManager,
    cachedToken: readLegacyStorageToken(storage),
    mutationSeq: 0,
    persistRequested: false,
    lastError: null,
    opChain: Promise.resolve(),
    hydrationPromise: null,
  };

  return {
    read: (): string | null =>
      state.cachedToken ?? readLegacyStorageToken(state.storage),
    write(token: string): void {
      const trimmed = token.trim();
      if (trimmed.length === 0) return;
      state.mutationSeq += 1;
      const targetSeq = state.mutationSeq;
      state.cachedToken = trimmed;
      enqueueDbStep(state, async () => {
        if (state.mutationSeq !== targetSeq) return;
        const writeRes = await writeTokenToIndexedDb(state.indexedDb, trimmed);
        if (state.mutationSeq !== targetSeq) return;
        if (writeRes.ok) {
          ensurePersistentStorageOnce(state);
          state.storage?.removeItem(OWNER_TOKEN_STORAGE_KEY);
          return;
        }
        state.lastError = writeRes.reason;
        state.storage?.setItem(OWNER_TOKEN_STORAGE_KEY, trimmed);
      }).catch((err: unknown) => {
        recordAsyncError(state, err);
      });
    },
    clear(): void {
      state.mutationSeq += 1;
      state.cachedToken = null;
      state.storage?.removeItem(OWNER_TOKEN_STORAGE_KEY);
      enqueueDbStep(state, async () => {
        const res = await deleteTokenFromIndexedDb(state.indexedDb);
        if (!res.ok) state.lastError = res.reason;
      }).catch((err: unknown) => {
        recordAsyncError(state, err);
      });
    },
    hydrate(): Promise<string | null> {
      state.hydrationPromise ??= enqueueDbStep(state, () =>
        runHydrationPass(state),
      );
      return state.hydrationPromise;
    },
  };
}

export function createBrowserCredentialStore(
  storageOrOptions?: StorageLike | BrowserCredentialStoreOptions | null,
): CredentialStore {
  const config = resolveStoreConfig(storageOrOptions);
  if (config.indexedDb !== null) {
    return createIndexedDbCredentialStore(
      config.storage,
      config.indexedDb,
      config.storageManager,
    );
  }
  const { storage } = config;
  return {
    read: (): string | null => readLegacyStorageToken(storage),
    write(token: string): void {
      const trimmed = token.trim();
      if (trimmed.length > 0) storage?.setItem(OWNER_TOKEN_STORAGE_KEY, trimmed);
    },
    clear(): void {
      storage?.removeItem(OWNER_TOKEN_STORAGE_KEY);
    },
    hydrate: (): Promise<string | null> =>
      Promise.resolve(readLegacyStorageToken(storage)),
  };
}

export function extractOneTimeCodeFromHash(hash: string): string | null {
  const normalized = hash.startsWith("#") ? hash.slice(1) : hash;
  if (normalized.length === 0) return null;
  const params = new URLSearchParams(normalized);
  const code = params.get("code")?.trim() ?? "";
  return code.length > 0 ? code : null;
}

export function stripHashFromBrowserUrl(win: LocationHistoryLike): void {
  if (win.location.hash.length === 0) return;
  const cleanUrl = `${win.location.pathname}${win.location.search}`;
  win.history.replaceState(null, "", cleanUrl);
}

export function consumeOneTimeCodeFromLocation(
  win: LocationHistoryLike,
): string | null {
  const code = extractOneTimeCodeFromHash(win.location.hash);
  if (code !== null) stripHashFromBrowserUrl(win);
  return code;
}
