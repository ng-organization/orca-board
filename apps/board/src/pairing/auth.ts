import {
  deleteTokenFromIndexedDb, readTokenFromIndexedDb, requestPersistentStorage, writeTokenToIndexedDb,
  type IndexedDbFactoryLike, type PersistentStorageLike,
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
  readonly location: { readonly pathname: string; readonly search: string; readonly hash: string };
  readonly history: { replaceState(data: unknown, unused: string, url?: string | URL | null): void };
  readonly addEventListener?: (type: "hashchange", listener: () => void) => void;
  readonly removeEventListener?: (type: "hashchange", listener: () => void) => void;
}

export const OWNER_TOKEN_STORAGE_KEY = "orca-board.owner-token";

function formatReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isStorageLike(arg: StorageLike | BrowserCredentialStoreOptions): arg is StorageLike {
  return "getItem" in arg && typeof arg.getItem === "function";
}

function resolveDefaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return { ok: true, storage: window.localStorage }.storage;
  } catch (err: unknown) {
    return { ok: false, reason: formatReason(err), storage: null }.storage;
  }
}

function resolveDefaultIndexedDb(): IndexedDbFactoryLike | null {
  return typeof globalThis.indexedDB === "undefined" ? null : globalThis.indexedDB;
}

function resolveDefaultStorageManager(): PersistentStorageLike | null {
  return typeof navigator === "undefined" || typeof navigator.storage === "undefined" ? null : navigator.storage;
}

function resolveStoreConfig(storageOrOptions?: StorageLike | BrowserCredentialStoreOptions | null) {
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
    storage: storageOrOptions.storage !== undefined ? storageOrOptions.storage : resolveDefaultStorage(),
    indexedDb: storageOrOptions.indexedDb !== undefined ? storageOrOptions.indexedDb : resolveDefaultIndexedDb(),
    storageManager:
      storageOrOptions.storageManager !== undefined ? storageOrOptions.storageManager : resolveDefaultStorageManager(),
  };
}

type StorageOpResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

function safeStorageGet(storage: StorageLike | null, key: string): StorageOpResult<string | null> {
  if (storage === null) return { ok: true, value: null };
  try {
    return { ok: true, value: storage.getItem(key) };
  } catch (err: unknown) {
    return { ok: false, reason: formatReason(err) };
  }
}

function safeStorageSet(storage: StorageLike | null, key: string, value: string): StorageOpResult<true> {
  if (storage === null) return { ok: true, value: true };
  try {
    storage.setItem(key, value);
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatReason(err) };
  }
}

function safeStorageRemove(storage: StorageLike | null, key: string): StorageOpResult<true> {
  if (storage === null) return { ok: true, value: true };
  try {
    storage.removeItem(key);
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatReason(err) };
  }
}

function normalizeToken(raw: string | null): string | null {
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function readLegacyStorageToken(storage: StorageLike | null, onFailure?: (reason: string) => void): string | null {
  const res = safeStorageGet(storage, OWNER_TOKEN_STORAGE_KEY);
  if (!res.ok) {
    onFailure?.(res.reason);
    return null;
  }
  return normalizeToken(res.value);
}

interface AsyncCredentialState {
  readonly storage: StorageLike | null;
  readonly indexedDb: IndexedDbFactoryLike;
  readonly storageManager: PersistentStorageLike | null;
  cachedToken: string | null;
  mutationSeq: number;
  hydrated: boolean;
  persistRequested: boolean;
  lastError: string | null;
  opChain: Promise<void>;
  inFlightHydration: Promise<string | null> | null;
}

function recordAsyncError(state: AsyncCredentialState, err: unknown): void {
  state.lastError = formatReason(err);
}

function removeLegacyCopy(state: AsyncCredentialState): void {
  const removed = safeStorageRemove(state.storage, OWNER_TOKEN_STORAGE_KEY);
  if (!removed.ok) state.lastError = removed.reason;
}

function ensurePersistentStorageOnce(state: AsyncCredentialState): void {
  if (state.persistRequested) return;
  state.persistRequested = true;
  requestPersistentStorage(state.storageManager).catch((err: unknown) => { recordAsyncError(state, err); });
}

function enqueueDbStep<T>(state: AsyncCredentialState, step: () => Promise<T>): Promise<T> {
  const next = state.opChain.then(step);
  state.opChain = next.then(() => undefined, (err: unknown) => { recordAsyncError(state, err); });
  return next;
}

async function runHydrationPass(state: AsyncCredentialState, seqAtEnqueue: number): Promise<string | null> {
  if (state.mutationSeq !== seqAtEnqueue) return state.cachedToken;
  const legacyToken = readLegacyStorageToken(state.storage, (reason) => { state.lastError = reason; });
  const readRes = await readTokenFromIndexedDb(state.indexedDb);
  if (state.mutationSeq !== seqAtEnqueue) return state.cachedToken;
  if (!readRes.ok) {
    state.lastError = readRes.reason;
    return state.cachedToken;
  }
  ensurePersistentStorageOnce(state);
  if (legacyToken !== null && legacyToken !== readRes.token) {
    const migrated = await writeTokenToIndexedDb(state.indexedDb, legacyToken);
    if (state.mutationSeq !== seqAtEnqueue) return state.cachedToken;
    state.cachedToken = legacyToken;
    if (migrated.ok) {
      state.hydrated = true;
      removeLegacyCopy(state);
    } else {
      state.lastError = migrated.reason;
    }
    return legacyToken;
  }
  state.cachedToken = readRes.token;
  state.hydrated = true;
  if (legacyToken !== null) removeLegacyCopy(state);
  return readRes.token;
}

function scheduleWriteToken(state: AsyncCredentialState, trimmed: string): void {
  state.mutationSeq += 1;
  const targetSeq = state.mutationSeq;
  state.cachedToken = trimmed;
  state.hydrated = true;
  state.inFlightHydration = null;
  enqueueDbStep(state, async () => {
    if (state.mutationSeq !== targetSeq) return;
    const writeRes = await writeTokenToIndexedDb(state.indexedDb, trimmed);
    if (state.mutationSeq !== targetSeq) return;
    if (writeRes.ok) {
      ensurePersistentStorageOnce(state);
      removeLegacyCopy(state);
      return;
    }
    state.lastError = writeRes.reason;
    const saved = safeStorageSet(state.storage, OWNER_TOKEN_STORAGE_KEY, trimmed);
    if (!saved.ok) state.lastError = saved.reason;
  }).catch((err: unknown) => { recordAsyncError(state, err); });
}

function scheduleClearToken(state: AsyncCredentialState): void {
  state.mutationSeq += 1;
  state.cachedToken = null;
  state.hydrated = true;
  state.inFlightHydration = null;
  removeLegacyCopy(state);
  enqueueDbStep(state, async () => {
    const res = await deleteTokenFromIndexedDb(state.indexedDb);
    if (!res.ok) state.lastError = res.reason;
  }).catch((err: unknown) => { recordAsyncError(state, err); });
}

function createIndexedDbCredentialStore(
  storage: StorageLike | null, indexedDb: IndexedDbFactoryLike, storageManager: PersistentStorageLike | null,
): CredentialStore {
  let initError: string | null = null;
  const initialLegacy = readLegacyStorageToken(storage, (reason) => { initError = reason; });
  const state: AsyncCredentialState = {
    storage, indexedDb, storageManager, cachedToken: initialLegacy, mutationSeq: 0,
    hydrated: false, persistRequested: false, lastError: initError,
    opChain: Promise.resolve(), inFlightHydration: null,
  };
  return {
    read(): string | null {
      if (state.hydrated || state.cachedToken !== null) return state.cachedToken;
      return readLegacyStorageToken(state.storage, (reason) => { state.lastError = reason; });
    },
    write(token: string): void {
      const trimmed = token.trim();
      if (trimmed.length > 0) scheduleWriteToken(state, trimmed);
    },
    clear(): void { scheduleClearToken(state); },
    hydrate(): Promise<string | null> {
      if (state.hydrated) return state.opChain.then(() => state.cachedToken);
      if (state.inFlightHydration !== null) return state.inFlightHydration;
      const seqAtEnqueue = state.mutationSeq;
      const pass = enqueueDbStep(state, () => runHydrationPass(state, seqAtEnqueue)).finally(() => {
        if (state.inFlightHydration === pass) state.inFlightHydration = null;
      });
      state.inFlightHydration = pass;
      return pass;
    },
  };
}

function createStorageOnlyCredentialStore(storage: StorageLike | null): CredentialStore {
  let storageBlocked = false;
  let memoryToken = readLegacyStorageToken(storage, () => { storageBlocked = true; });
  const readCurrent = (): string | null => {
    if (storage === null) return null;
    if (storageBlocked) return memoryToken;
    const res = safeStorageGet(storage, OWNER_TOKEN_STORAGE_KEY);
    if (!res.ok) { storageBlocked = true; return memoryToken; }
    return normalizeToken(res.value);
  };
  return {
    read: readCurrent,
    write(token: string): void {
      const trimmed = token.trim();
      if (trimmed.length === 0) return;
      memoryToken = trimmed;
      if (!safeStorageSet(storage, OWNER_TOKEN_STORAGE_KEY, trimmed).ok) storageBlocked = true;
    },
    clear(): void {
      memoryToken = null;
      if (!safeStorageRemove(storage, OWNER_TOKEN_STORAGE_KEY).ok) storageBlocked = true;
    },
    hydrate: (): Promise<string | null> => Promise.resolve(readCurrent()),
  };
}

export function createBrowserCredentialStore(
  storageOrOptions?: StorageLike | BrowserCredentialStoreOptions | null,
): CredentialStore {
  const config = resolveStoreConfig(storageOrOptions);
  if (config.indexedDb !== null) {
    return createIndexedDbCredentialStore(config.storage, config.indexedDb, config.storageManager);
  }
  return createStorageOnlyCredentialStore(config.storage);
}

export function extractOneTimeCodeFromHash(hash: string): string | null {
  const normalized = hash.startsWith("#") ? hash.slice(1) : hash;
  if (normalized.length === 0) return null;
  const code = new URLSearchParams(normalized).get("code")?.trim() ?? "";
  return code.length > 0 ? code : null;
}

export function stripHashFromBrowserUrl(win: LocationHistoryLike): void {
  if (win.location.hash.length === 0) return;
  win.history.replaceState(null, "", `${win.location.pathname}${win.location.search}`);
}

export function consumeOneTimeCodeFromLocation(win: LocationHistoryLike): string | null {
  const code = extractOneTimeCodeFromHash(win.location.hash);
  if (code !== null) stripHashFromBrowserUrl(win);
  return code;
}
