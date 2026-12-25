interface ForegroundEventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

interface VisibilityDocumentLike extends ForegroundEventTargetLike {
  readonly visibilityState?: DocumentVisibilityState;
}

/**
 * Subscribes to foreground resume signals (`pageshow` and non-hidden `visibilitychange`)
 * and returns an unsubscribe callback.
 */
export function subscribeForegroundResume(
  win: ForegroundEventTargetLike,
  doc: VisibilityDocumentLike | null,
  onResume: () => void,
): () => void {
  const handleResume = (): void => {
    if (doc?.visibilityState === "hidden") {
      return;
    }
    onResume();
  };
  win.addEventListener("pageshow", handleResume);
  doc?.addEventListener("visibilitychange", handleResume);
  return (): void => {
    win.removeEventListener("pageshow", handleResume);
    doc?.removeEventListener("visibilitychange", handleResume);
  };
}
