import { enShellRecovery, zhCnShellRecovery } from "@orca-board/i18n";

const ROOT_ID = "orca-board-root";
const FALLBACK_ID = "orca-board-boot-fallback";
const LOCALE_KEY = "orca-board.locale";
const SHELL_CACHE_PREFIX = "orca-board-shell:";
const BOOT_TIMEOUT_MS = 10_000;
const RUNTIME_ERROR_GRACE_MS = 50;
const CACHE_CLEAR_TIMEOUT_MS = 3_000;

type FallbackLocale = "zh-CN" | "en";

interface FallbackCopy {
  readonly heading: string;
  readonly body: string;
  readonly action: string;
}

interface CacheClearResult {
  readonly ok: boolean;
  readonly reason: string | null;
}

interface FallbackState {
  dismissed: boolean;
  shown: boolean;
  reloading: boolean;
  timeoutTimer: number | null;
  errorTimer: number | null;
  observer: MutationObserver | null;
}

const COPY: Readonly<Record<FallbackLocale, FallbackCopy>> = {
  "zh-CN": {
    heading: zhCnShellRecovery["shell_recovery.boot_heading"],
    body: zhCnShellRecovery["shell_recovery.boot_body"],
    action: zhCnShellRecovery["shell_recovery.reload_action"],
  },
  en: {
    heading: enShellRecovery["shell_recovery.boot_heading"],
    body: enShellRecovery["shell_recovery.boot_body"],
    action: enShellRecovery["shell_recovery.reload_action"],
  },
};

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readStoredLocale(): { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly reason: string } {
  try {
    return { ok: true, value: window.localStorage.getItem(LOCALE_KEY) };
  } catch (err: unknown) {
    return { ok: false, reason: formatError(err) };
  }
}

function resolveLocale(): FallbackLocale {
  const stored = readStoredLocale();
  const preferred = stored.ok && stored.value !== null && stored.value.length > 0 ? stored.value : document.documentElement.lang;
  const raw = (preferred.length > 0 ? preferred : navigator.language).toLowerCase();
  return raw.startsWith("en") ? "en" : "zh-CN";
}

function isBoardMounted(): boolean {
  const root = document.getElementById(ROOT_ID);
  return root !== null && root.children.length > 0;
}

function clearShellCachesOnly(): Promise<CacheClearResult> {
  if (typeof caches === "undefined" || typeof caches.keys !== "function") {
    return Promise.resolve({ ok: true, reason: null });
  }
  return caches
    .keys()
    .then((keys) => Promise.all(keys.filter((key) => key.startsWith(SHELL_CACHE_PREFIX)).map((key) => caches.delete(key))))
    .then(
      () => ({ ok: true, reason: null }),
      (err: unknown) => ({ ok: false, reason: formatError(err) }),
    );
}

function ensureFallbackContainer(): HTMLElement | null {
  const existing = document.getElementById(FALLBACK_ID);
  if (existing !== null) return existing;
  if (document.readyState === "loading") return null;
  const el = document.createElement("div");
  el.id = FALLBACK_ID;
  el.className = "boot-fallback";
  el.setAttribute("role", "alert");
  el.hidden = true;
  document.body.appendChild(el);
  return el;
}

function isMainScriptFailure(event: Event): boolean {
  const target = event.target;
  if (!(target instanceof HTMLScriptElement)) return false;
  return target.src.includes("/assets/index-") || target.type === "module";
}

function clearTimers(state: FallbackState): void {
  if (state.timeoutTimer !== null) {
    window.clearTimeout(state.timeoutTimer);
    state.timeoutTimer = null;
  }
  if (state.errorTimer !== null) {
    window.clearTimeout(state.errorTimer);
    state.errorTimer = null;
  }
}

function buildFallbackCard(copy: FallbackCopy, onReload: (button: HTMLButtonElement) => void): HTMLDivElement {
  const card = document.createElement("div");
  card.className = "boot-fallback-card";
  const heading = document.createElement("h1");
  heading.className = "boot-fallback-title";
  heading.textContent = copy.heading;
  const desc = document.createElement("p");
  desc.className = "boot-fallback-body";
  desc.textContent = copy.body;
  const actions = document.createElement("div");
  actions.className = "boot-fallback-actions";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "boot-fallback-btn";
  button.textContent = copy.action;
  button.addEventListener("click", () => { onReload(button); });
  actions.appendChild(button);
  card.appendChild(heading);
  card.appendChild(desc);
  card.appendChild(actions);
  return card;
}

function triggerReload(state: FallbackState, button: HTMLButtonElement): void {
  if (state.reloading) return;
  state.reloading = true;
  button.disabled = true;
  let navigated = false;
  const navigate = (): void => {
    if (navigated) return;
    navigated = true;
    window.clearTimeout(timer);
    window.location.reload();
  };
  const timer = window.setTimeout(navigate, CACHE_CLEAR_TIMEOUT_MS);
  clearShellCachesOnly().then(
    (result) => {
      if (!result.ok && result.reason !== null) {
        button.dataset["cacheClearError"] = result.reason;
      }
      navigate();
    },
    (err: unknown) => {
      button.dataset["cacheClearError"] = formatError(err);
      navigate();
    },
  );
}

function createFallbackController() {
  const state: FallbackState = {
    dismissed: false, shown: false, reloading: false, timeoutTimer: null, errorTimer: null, observer: null,
  };
  const onWindowError = (event: Event): void => {
    if (state.dismissed) return;
    if (isMainScriptFailure(event)) show();
    else if (!isBoardMounted()) scheduleErrorCheck();
  };
  const onUnhandledRejection = (): void => {
    if (!state.dismissed && !isBoardMounted()) scheduleErrorCheck();
  };
  const dismiss = (): void => {
    if (state.dismissed) return;
    state.dismissed = true;
    state.shown = false;
    clearTimers(state);
    window.removeEventListener("error", onWindowError, true);
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
    state.observer?.disconnect();
    state.observer = null;
    const container = document.getElementById(FALLBACK_ID);
    if (container !== null) {
      container.hidden = true;
      container.textContent = "";
    }
  };
  const show = (): void => {
    if (state.dismissed || state.shown) return;
    if (isBoardMounted()) { dismiss(); return; }
    const container = ensureFallbackContainer();
    if (container === null) { scheduleErrorCheck(); return; }
    state.shown = true;
    clearTimers(state);
    container.textContent = "";
    container.appendChild(buildFallbackCard(COPY[resolveLocale()], (btn) => { triggerReload(state, btn); }));
    container.hidden = false;
  };
  const scheduleErrorCheck = (): void => {
    if (state.dismissed || state.shown || state.errorTimer !== null) return;
    state.errorTimer = window.setTimeout(() => { state.errorTimer = null; show(); }, RUNTIME_ERROR_GRACE_MS);
  };
  const watchRoot = (): void => {
    if (state.observer !== null) return;
    const root = document.getElementById(ROOT_ID);
    if (root !== null && typeof MutationObserver === "function") {
      state.observer = new MutationObserver(() => { if (isBoardMounted()) dismiss(); });
      state.observer.observe(root, { childList: true });
    }
  };
  const start = (): void => {
    if (isBoardMounted()) { dismiss(); return; }
    watchRoot();
    window.addEventListener("error", onWindowError, true);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    state.timeoutTimer = window.setTimeout(show, BOOT_TIMEOUT_MS);
  };
  return { start, watchRoot, dismiss };
}

function installBootFallback(): void {
  const controller = createFallbackController();
  Reflect.set(window, "__ORCA_BOOT_FALLBACK_DISMISS__", controller.dismiss);
  controller.start();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", controller.watchRoot, { once: true });
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  installBootFallback();
}
