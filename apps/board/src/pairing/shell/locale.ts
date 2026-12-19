import type { Locale } from "@orca-board/i18n";
import type { StorageLike } from "./auth.ts";

export const LOCALE_STORAGE_KEY = "orca-board.locale";

type StorageResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function parseStoredLocale(raw: string | null): Locale | null {
  if (raw === "zh-CN" || raw === "en") {
    return raw;
  }
  return null;
}

function tryReadWindowLocalStorage(): StorageResult<StorageLike> {
  try {
    return { ok: true, value: window.localStorage };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function resolveDefaultStorage(
  storage: StorageLike | null | undefined,
): StorageLike | null {
  if (storage !== undefined) {
    return storage;
  }
  if (typeof window === "undefined") {
    return null;
  }
  const result = tryReadWindowLocalStorage();
  return result.ok ? result.value : null;
}

function tryReadStorageItem(storage: StorageLike, key: string): StorageResult<string | null> {
  try {
    return { ok: true, value: storage.getItem(key) };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function tryWriteStorageItem(storage: StorageLike, key: string, value: string): StorageResult<true> {
  try {
    storage.setItem(key, value);
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function readStoredLocale(
  storage?: StorageLike | null,
): Locale | null {
  const resolved = resolveDefaultStorage(storage);
  if (resolved === null) {
    return null;
  }
  const read = tryReadStorageItem(resolved, LOCALE_STORAGE_KEY);
  return read.ok ? parseStoredLocale(read.value) : null;
}

export function detectInitialLocale(options?: {
  readonly storage?: StorageLike | null;
  readonly navigatorLanguage?: string | undefined;
}): Locale {
  const saved = readStoredLocale(options?.storage);
  if (saved !== null) {
    return saved;
  }
  const browserLang =
    options?.navigatorLanguage ??
    (typeof navigator !== "undefined" ? navigator.language : "");
  return browserLang.toLowerCase().startsWith("en") ? "en" : "zh-CN";
}

export function persistLocale(
  locale: Locale,
  storage?: StorageLike | null,
): void {
  const resolved = resolveDefaultStorage(storage);
  if (resolved !== null) {
    void tryWriteStorageItem(resolved, LOCALE_STORAGE_KEY, locale);
  }
}

export function toggleLocale(current: Locale): Locale {
  return current === "zh-CN" ? "en" : "zh-CN";
}
