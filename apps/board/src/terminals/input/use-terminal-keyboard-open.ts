import { useSyncExternalStore } from "react";
import { readWindowViewportState, subscribeWindowViewport } from "../../shared/shell/visual-viewport-store.ts";

function readViewportKeyboardOpen(): boolean {
  return readWindowViewportState()?.keyboardOpen ?? false;
}

export function useTerminalKeyboardOpen(): boolean {
  return useSyncExternalStore(
    subscribeWindowViewport,
    readViewportKeyboardOpen,
    () => false,
  );
}
