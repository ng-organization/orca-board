export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type BrowserStorageKind = "local" | "session";

export type StorageOpResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function formatStorageError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function tryGetBrowserStorage(
  kind: BrowserStorageKind,
): StorageOpResult<StorageLike | null> {
  if (typeof window === "undefined") {
    return { ok: true, value: null };
  }
  try {
    const storage =
      kind === "local" ? window.localStorage : window.sessionStorage;
    return { ok: true, value: storage };
  } catch (err: unknown) {
    return { ok: false, reason: formatStorageError(err) };
  }
}

export function tryReadStorageItem(
  storage: StorageLike | null,
  key: string,
): StorageOpResult<string | null> {
  if (storage === null) {
    return { ok: true, value: null };
  }
  try {
    return { ok: true, value: storage.getItem(key) };
  } catch (err: unknown) {
    return { ok: false, reason: formatStorageError(err) };
  }
}

export function tryWriteStorageItem(
  storage: StorageLike | null,
  key: string,
  value: string,
): StorageOpResult<true> {
  if (storage === null) {
    return { ok: true, value: true };
  }
  try {
    storage.setItem(key, value);
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatStorageError(err) };
  }
}

export function tryRemoveStorageItem(
  storage: StorageLike | null,
  key: string,
): StorageOpResult<true> {
  if (storage === null) {
    return { ok: true, value: true };
  }
  try {
    storage.removeItem(key);
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatStorageError(err) };
  }
}

export function readBrowserStorageItem(
  kind: BrowserStorageKind,
  key: string,
): string | null {
  const storageRes = tryGetBrowserStorage(kind);
  if (!storageRes.ok) {
    return null;
  }
  const readRes = tryReadStorageItem(storageRes.value, key);
  return readRes.ok ? readRes.value : null;
}

export function writeBrowserStorageItem(
  kind: BrowserStorageKind,
  key: string,
  value: string,
): boolean {
  const storageRes = tryGetBrowserStorage(kind);
  if (!storageRes.ok || storageRes.value === null) {
    return false;
  }
  return tryWriteStorageItem(storageRes.value, key, value).ok;
}
