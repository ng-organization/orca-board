import { t } from "@orca-board/i18n";
import { Component, type ErrorInfo, type ReactNode } from "react";

const SHELL_CACHE_PREFIX = "orca-board-shell:";
const CACHE_CLEAR_TIMEOUT_MS = 3_000;

interface BoardErrorBoundaryProps {
  readonly children: ReactNode;
}

interface BoardErrorBoundaryState {
  readonly hasError: boolean;
  readonly reloading: boolean;
}

function resolveBoundaryLocale(): "zh-CN" | "en" {
  const raw = (typeof document !== "undefined" ? document.documentElement.lang : "").toLowerCase();
  return raw.startsWith("en") ? "en" : "zh-CN";
}

function recordError(key: string, err: unknown): void {
  Reflect.set(globalThis, key, err instanceof Error ? err.message : String(err));
}

function clearShellCachesBounded(): Promise<void> {
  if (typeof caches === "undefined" || typeof caches.keys !== "function") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, CACHE_CLEAR_TIMEOUT_MS);
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith(SHELL_CACHE_PREFIX)).map((key) => caches.delete(key))))
      .then(finish, (err: unknown) => {
        recordError("__ORCA_LAST_CACHE_CLEAR_ERROR__", err);
        finish();
      });
  });
}

export class BoardErrorBoundary extends Component<BoardErrorBoundaryProps, BoardErrorBoundaryState> {
  override state: BoardErrorBoundaryState = { hasError: false, reloading: false };

  static getDerivedStateFromError(): Partial<BoardErrorBoundaryState> {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    Reflect.set(globalThis, "__ORCA_LAST_RENDER_ERROR__", {
      message: error.message,
      componentStack: info.componentStack ?? "",
    });
  }

  private readonly handleReload = (): void => {
    if (this.state.reloading) return;
    this.setState({ reloading: true });
    clearShellCachesBounded().then(
      () => { window.location.reload(); },
      (err: unknown) => {
        recordError("__ORCA_LAST_CACHE_CLEAR_ERROR__", err);
        window.location.reload();
      },
    );
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    const locale = resolveBoundaryLocale();
    return (
      <div
        role="alert"
        className="fixed inset-0 z-50 flex min-h-full items-center justify-center bg-bg-page px-4 py-6 text-text-primary"
      >
        <div className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-border-subtle bg-bg-surface p-6">
          <h1 className="m-0 text-project leading-compact font-semibold text-text-primary">
            {t(locale, "shell_recovery.boot_heading")}
          </h1>
          <p className="m-0 text-body leading-body text-text-secondary">
            {t(locale, "shell_recovery.boot_body")}
          </p>
          <div className="pt-2">
            <button
              type="button"
              disabled={this.state.reloading}
              onClick={this.handleReload}
              className="inline-flex min-h-11 min-w-30 cursor-pointer items-center justify-center rounded-lg border-0 bg-accent px-6 py-2 text-body font-semibold text-text-on-accent disabled:cursor-default disabled:opacity-60"
            >
              {t(locale, "shell_recovery.reload_action")}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
