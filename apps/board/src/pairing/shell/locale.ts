import type { Locale } from "@orca-board/i18n";
import type { StorageLike } from "./auth.ts";

export const LOCALE_STORAGE_KEY = "orca-board.locale";

function parseStoredLocale(raw: string | null): Locale | null {
  if (raw === "zh-CN" || raw === "en") {
    return raw;
  }
  return null;
}

export function detectInitialLocale(options?: {
  readonly storage?: StorageLike | null;
  readonly navigatorLanguage?: string | undefined;
}): Locale {
  const storage =
    options?.storage !== undefined
      ? options.storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (storage !== null) {
    const saved = parseStoredLocale(storage.getItem(LOCALE_STORAGE_KEY));
    if (saved !== null) {
      return saved;
    }
  }
  const browserLang =
    options?.navigatorLanguage ??
    (typeof navigator !== "undefined" ? navigator.language : "");
  return browserLang.toLowerCase().startsWith("en") ? "en" : "zh-CN";
}

export function persistLocale(
  locale: Locale,
  storage: StorageLike | null = typeof window !== "undefined"
    ? window.localStorage
    : null,
): void {
  if (storage !== null) {
    storage.setItem(LOCALE_STORAGE_KEY, locale);
  }
}

export function toggleLocale(current: Locale): Locale {
  return current === "zh-CN" ? "en" : "zh-CN";
}
