import type { Locale } from "@orca-board/i18n";
import {
  tryGetBrowserStorage,
  tryReadStorageItem,
  tryWriteStorageItem,
  type StorageLike,
} from "../../shared/shell/safe-storage.ts";

export const LOCALE_STORAGE_KEY = "orca-board.locale";

function parseStoredLocale(raw: string | null): Locale | null {
  if (raw === "zh-CN" || raw === "en") {
    return raw;
  }
  return null;
}

function resolveDefaultStorage(
  storage: StorageLike | null | undefined,
): StorageLike | null {
  if (storage !== undefined) {
    return storage;
  }
  const result = tryGetBrowserStorage("local");
  return result.ok ? result.value : null;
}

export function readStoredLocale(
  storage?: StorageLike | null,
): Locale | null {
  const read = tryReadStorageItem(resolveDefaultStorage(storage), LOCALE_STORAGE_KEY);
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
  void tryWriteStorageItem(resolveDefaultStorage(storage), LOCALE_STORAGE_KEY, locale);
}

export function toggleLocale(current: Locale): Locale {
  return current === "zh-CN" ? "en" : "zh-CN";
}
