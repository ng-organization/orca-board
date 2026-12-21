import { t, type Locale } from "@orca-board/i18n";
import { readBrowserStorageItem, writeBrowserStorageItem } from "../../shared/shell/safe-storage.ts";

const WIDE_VIEWPORT_QUERY = "(min-width: 1024px)";
const RELOAD_GUARD_KEY = "orca-board.version-reload-attempted";

export function readIsWideViewport(): boolean {
  if (typeof window === "undefined") return false;
  return typeof window.matchMedia === "function"
    ? window.matchMedia(WIDE_VIEWPORT_QUERY).matches
    : window.innerWidth >= 1024;
}

export function subscribeWideViewport(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("resize", onStoreChange);
  if (typeof window.matchMedia !== "function") {
    return () => {
      window.removeEventListener("resize", onStoreChange);
    };
  }
  const mql = window.matchMedia(WIDE_VIEWPORT_QUERY);
  mql.addEventListener("change", onStoreChange);
  return () => {
    window.removeEventListener("resize", onStoreChange);
    mql.removeEventListener("change", onStoreChange);
  };
}

export function defaultReloadPage(): void {
  if (typeof window === "undefined" || readBrowserStorageItem("session", RELOAD_GUARD_KEY) === "1") return;
  writeBrowserStorageItem("session", RELOAD_GUARD_KEY, "1");
  window.location.reload();
}

export function formatBoardDocumentTitle(locale: Locale, waitingCount: number): string {
  const title = t(locale, "board.page_title");
  return waitingCount > 0 ? t(locale, "board.page_title_waiting", { count: waitingCount, title }) : title;
}
