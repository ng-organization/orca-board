import { reportBackgroundFailure } from "../../shared/errors/report-background-failure.ts";
import {
  tryGetBrowserStorage,
  tryReadStorageItem,
  tryRemoveStorageItem,
  tryWriteStorageItem,
  type StorageLike,
} from "../../shared/shell/safe-storage.ts";
import {
  deleteTokenFromIndexedDb, readTokenFromIndexedDb, requestPersistentStorage, writeTokenToIndexedDb,
  type IndexedDbFactoryLike, type PersistentStorageLike,
} from "./indexed-db-credentials.ts";

export type { StorageLike } from "../../shared/shell/safe-storage.ts";

export interface CredentialStore {
  read(): string | null;
  write(token: string): void;
  clear(): void;
  hydrate?(): Promise<string | null>;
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

function resolveDefaultStorage(): { readonly storage: StorageLike | null; readonly failed: boolean } {
  const res = tryGetBrowserStorage("local");
  return res.ok ? { storage: res.value, failed: false } : { storage: null, failed: true };
}

function resolveDefaultIndexedDb(): IndexedDbFactoryLike | null {
  return typeof globalThis.indexedDB === "undefined" ? null : globalThis.indexedDB;
}

function resolveDefaultStorageManager(): PersistentStorageLike | null {
  return typeof navigator === "undefined" || typeof navigator.storage === "undefined" ? null : navigator.storage;
}

function resolveStoreConfig(storageOrOptions?: StorageLike | BrowserCredentialStoreOptions | null) {
  if (storageOrOptions === undefined) {
    const resolvedStorage = resolveDefaultStorage();
    return {
      storage: resolvedStorage.storage,
      defaultStorageFailed: resolvedStorage.failed,
      indexedDb: resolveDefaultIndexedDb(),
      storageManager: resolveDefaultStorageManager(),
    };
  }
  if (storageOrOptions === null || isStorageLike(storageOrOptions)) {
    return { storage: storageOrOptions, defaultStorageFailed: false, indexedDb: null, storageManager: null };
  }
  const resolvedStorage = storageOrOptions.storage !== undefined
    ? { storage: storageOrOptions.storage, failed: false }
    : resolveDefaultStorage();
  return {
    storage: resolvedStorage.storage,
    defaultStorageFailed: resolvedStorage.failed,
    indexedDb: storageOrOptions.indexedDb !== undefined ? storageOrOptions.indexedDb : resolveDefaultIndexedDb(),
    storageManager:
      storageOrOptions.storageManager !== undefined ? storageOrOptions.storageManager : resolveDefaultStorageManager(),
  };
}

function normalizeToken(raw: string | null): string | null {
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function readLegacyStorageToken(storage: StorageLike | null, onFailure?: (reason: string) => void): string | null {
  const res = tryReadStorageItem(storage, OWNER_TOKEN_STORAGE_KEY);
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
  pendingLegacyReadFailure: boolean;
  lastError: string | null;
  opChain: Promise<void>;
  inFlightHydration: Promise<string | null> | null;
}

function reportHydrateStorageFailure(): void {
  reportBackgroundFailure("credential_hydrate", undefined, "storage_error");
}

function recordAsyncError(state: AsyncCredentialState, err: unknown): void {
  state.lastError = formatReason(err);
}

function removeLegacyCopy(state: AsyncCredentialState): void {
  const removed = tryRemoveStorageItem(state.storage, OWNER_TOKEN_STORAGE_KEY);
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
  let hydrationFailed = state.pendingLegacyReadFailure;
  state.pendingLegacyReadFailure = false;
  const legacyToken = readLegacyStorageToken(state.storage, (reason) => {
    state.lastError = reason;
    hydrationFailed = true;
  });
  const readRes = await readTokenFromIndexedDb(state.indexedDb);
  if (state.mutationSeq !== seqAtEnqueue) return state.cachedToken;
  if (!readRes.ok) {
    state.lastError = readRes.reason;
    reportHydrateStorageFailure();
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
      hydrationFailed = true;
    }
    if (hydrationFailed) reportHydrateStorageFailure();
    return legacyToken;
  }
  state.cachedToken = readRes.token;
  state.hydrated = true;
  if (legacyToken !== null) removeLegacyCopy(state);
  if (hydrationFailed) reportHydrateStorageFailure();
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
    const saved = tryWriteStorageItem(state.storage, OWNER_TOKEN_STORAGE_KEY, trimmed);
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
  storage: StorageLike | null,
  indexedDb: IndexedDbFactoryLike,
  storageManager: PersistentStorageLike | null,
  defaultStorageFailed: boolean,
): CredentialStore {
  let initError: string | null = null;
  let pendingLegacyReadFailure = defaultStorageFailed;
  const initialLegacy = readLegacyStorageToken(storage, (reason) => {
    initError = reason;
    pendingLegacyReadFailure = true;
  });
  const state: AsyncCredentialState = {
    storage, indexedDb, storageManager, cachedToken: initialLegacy, mutationSeq: 0,
    hydrated: false, persistRequested: false, pendingLegacyReadFailure, lastError: initError,
    opChain: Promise.resolve(), inFlightHydration: null,
  };
  return {
    read(): string | null {
      if (state.hydrated || state.cachedToken !== null) return state.cachedToken;
      return readLegacyStorageToken(state.storage, (reason) => {
        state.lastError = reason;
        state.pendingLegacyReadFailure = true;
      });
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

function createStorageOnlyCredentialStore(
  storage: StorageLike | null,
  defaultStorageFailed: boolean,
): CredentialStore {
  let storageBlocked = defaultStorageFailed;
  let pendingReadFailure = defaultStorageFailed;
  let memoryToken = readLegacyStorageToken(storage, () => {
    storageBlocked = true;
    pendingReadFailure = true;
  });
  const readCurrent = (): string | null => {
    if (storage === null) return null;
    if (storageBlocked) return memoryToken;
    const res = tryReadStorageItem(storage, OWNER_TOKEN_STORAGE_KEY);
    if (!res.ok) {
      storageBlocked = true;
      pendingReadFailure = true;
      return memoryToken;
    }
    return normalizeToken(res.value);
  };
  return {
    read: readCurrent,
    write(token: string): void {
      const trimmed = token.trim();
      if (trimmed.length === 0) return;
      memoryToken = trimmed;
      if (!tryWriteStorageItem(storage, OWNER_TOKEN_STORAGE_KEY, trimmed).ok) storageBlocked = true;
    },
    clear(): void {
      memoryToken = null;
      if (!tryRemoveStorageItem(storage, OWNER_TOKEN_STORAGE_KEY).ok) storageBlocked = true;
    },
    hydrate: (): Promise<string | null> => {
      const value = readCurrent();
      if (pendingReadFailure) {
        pendingReadFailure = false;
        reportHydrateStorageFailure();
      }
      return Promise.resolve(value);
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
      config.defaultStorageFailed,
    );
  }
  return createStorageOnlyCredentialStore(config.storage, config.defaultStorageFailed);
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
