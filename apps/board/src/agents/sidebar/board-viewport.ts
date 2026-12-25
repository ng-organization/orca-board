import { t, type Locale } from "@orca-board/i18n";
import { useSyncExternalStore } from "react";

const WIDE_MIN_WIDTH_PX = 1024;
const PHONE_MAX_WIDTH_PX = 767;

interface ViewportCheck {
  readonly read: () => boolean;
  readonly subscribe: (onStoreChange: () => void) => () => void;
}

function createViewportCheck(query: string, matchesWidth: (width: number) => boolean): ViewportCheck {
  return {
    read: () => {
      if (typeof window === "undefined") return false;
      return typeof window.matchMedia === "function" ? window.matchMedia(query).matches : matchesWidth(window.innerWidth);
    },
    subscribe: (onStoreChange) => {
      if (typeof window === "undefined") return () => undefined;
      window.addEventListener("resize", onStoreChange);
      const mql = typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
      mql?.addEventListener("change", onStoreChange);
      return () => {
        window.removeEventListener("resize", onStoreChange);
        mql?.removeEventListener("change", onStoreChange);
      };
    },
  };
}

const wideViewport = createViewportCheck(`(min-width: ${String(WIDE_MIN_WIDTH_PX)}px)`, (width) => width >= WIDE_MIN_WIDTH_PX);
const phoneViewport = createViewportCheck(`(max-width: ${String(PHONE_MAX_WIDTH_PX)}px)`, (width) => width <= PHONE_MAX_WIDTH_PX);

export const readIsWideViewport = wideViewport.read;
export const subscribeWideViewport = wideViewport.subscribe;

/** True below 768px, the same line styles.css draws for phones; follows rotation and window resizing. */
export function useIsPhoneViewport(): boolean {
  return useSyncExternalStore(phoneViewport.subscribe, phoneViewport.read, () => false);
}

export function defaultReloadPage(): void {
  if (typeof window === "undefined") return;
  window.location.reload();
}

export function formatBoardDocumentTitle(locale: Locale, waitingCount: number): string {
  const title = t(locale, "board.page_title");
  return waitingCount > 0 ? t(locale, "board.page_title_waiting", { count: waitingCount, title }) : title;
}
