import { enShellRecovery, zhCnShellRecovery } from "@orca-board/i18n";
import { readBrowserStorageItem } from "../../shared/shell/safe-storage.ts";

const ROOT_ID = "orca-board-root";
const FALLBACK_ID = "orca-board-boot-fallback";
const LOCALE_KEY = "orca-board.locale";
const SHELL_CACHE_PREFIX = "orca-board-shell:";
const DISMISS_GLOBAL_KEY = "__ORCA_BOOT_FALLBACK_DISMISS__";
const RESET_EVENT = "orca-boot-fallback-reset";
const MAIN_SCRIPT_SELECTOR = 'script[type="module"][src*="/assets/index-"]';
const BOOT_TIMEOUT_MS = 10_000;
const SLOW_BOOT_MAX_MS = 120_000;
const RUNTIME_ERROR_GRACE_MS = 50;
const CACHE_CLEAR_TIMEOUT_MS = 3_000;

type FallbackLocale = "zh-CN" | "en";
type FallbackMode = "idle" | "slow" | "failed" | "dismissed";

interface SlowCopy { readonly heading: string; readonly body: string }
interface FailureCopy extends SlowCopy { readonly action: string }
interface CacheClearResult { readonly ok: boolean; readonly reason: string | null }

interface FallbackState {
  mode: FallbackMode;
  reloading: boolean;
  startedBeforeComplete: boolean;
  mainScriptLoaded: boolean;
  mainScriptErrored: boolean;
  windowLoaded: boolean;
  runtimeErrored: boolean;
  bootTimer: number | null;
  hardTimeoutTimer: number | null;
  graceTimer: number | null;
  observer: MutationObserver | null;
}

interface FallbackContext {
  readonly state: FallbackState;
  detachListeners: () => void;
}

const SLOW_COPY: Readonly<Record<FallbackLocale, SlowCopy>> = {
  "zh-CN": {
    heading: zhCnShellRecovery["shell_recovery.slow_boot_heading"],
    body: zhCnShellRecovery["shell_recovery.slow_boot_body"],
  },
  en: {
    heading: enShellRecovery["shell_recovery.slow_boot_heading"],
    body: enShellRecovery["shell_recovery.slow_boot_body"],
  },
};

const FAILURE_COPY: Readonly<Record<FallbackLocale, FailureCopy>> = {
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

function resolveLocale(): FallbackLocale {
  const stored = readBrowserStorageItem("local", LOCALE_KEY);
  const preferred = stored !== null && stored.length > 0 ? stored : document.documentElement.lang;
  const raw = (preferred.length > 0 ? preferred : navigator.language).toLowerCase();
  return raw.startsWith("en") ? "en" : "zh-CN";
}

function isBoardMounted(): boolean {
  const root = document.getElementById(ROOT_ID);
  return root !== null && root.children.length > 0;
}

function isMainScriptElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLScriptElement)) return false;
  const attrSrc = target.getAttribute("src") ?? "";
  return attrSrc.includes("/assets/index-") || target.src.includes("/assets/index-") || target.type === "module";
}

function isMainScriptDownloading(state: FallbackState): boolean {
  if (document.querySelector<HTMLScriptElement>(MAIN_SCRIPT_SELECTOR) === null) return false;
  if (state.mainScriptLoaded || state.mainScriptErrored || state.runtimeErrored || state.windowLoaded) return false;
  return !(state.startedBeforeComplete && document.readyState === "complete");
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

function clearTimer(timerId: number | null): null {
  if (timerId !== null) window.clearTimeout(timerId);
  return null;
}

function clearTimers(state: FallbackState): void {
  state.bootTimer = clearTimer(state.bootTimer);
  state.hardTimeoutTimer = clearTimer(state.hardTimeoutTimer);
  state.graceTimer = clearTimer(state.graceTimer);
}

function buildCardShell(copy: SlowCopy): HTMLDivElement {
  const card = document.createElement("div");
  card.className = "boot-fallback-card";
  const heading = document.createElement("h1");
  heading.className = "boot-fallback-title";
  heading.textContent = copy.heading;
  const desc = document.createElement("p");
  desc.className = "boot-fallback-body";
  desc.textContent = copy.body;
  card.appendChild(heading);
  card.appendChild(desc);
  return card;
}

function buildFailureCard(copy: FailureCopy, onReload: (button: HTMLButtonElement) => void): HTMLDivElement {
  const card = buildCardShell(copy);
  const actions = document.createElement("div");
  actions.className = "boot-fallback-actions";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "boot-fallback-btn";
  button.textContent = copy.action;
  button.addEventListener("click", () => { onReload(button); });
  actions.appendChild(button);
  card.appendChild(actions);
  return card;
}

function presentCard(container: HTMLElement, role: "status" | "alert", card: HTMLDivElement): void {
  container.setAttribute("role", role);
  container.textContent = "";
  container.appendChild(card);
  container.hidden = false;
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
      if (!result.ok && result.reason !== null) button.dataset["cacheClearError"] = result.reason;
      navigate();
    },
    (err: unknown) => {
      button.dataset["cacheClearError"] = formatError(err);
      navigate();
    },
  );
}

function createInitialState(): FallbackState {
  return {
    mode: "idle", reloading: false, startedBeforeComplete: document.readyState !== "complete",
    mainScriptLoaded: false, mainScriptErrored: false, windowLoaded: false, runtimeErrored: false,
    bootTimer: null, hardTimeoutTimer: null, graceTimer: null, observer: null,
  };
}

function dismissFallback(ctx: FallbackContext): void {
  if (ctx.state.mode === "dismissed") return;
  ctx.state.mode = "dismissed";
  clearTimers(ctx.state);
  ctx.detachListeners();
  ctx.state.observer?.disconnect();
  ctx.state.observer = null;
  const container = document.getElementById(FALLBACK_ID);
  if (container !== null) {
    container.hidden = true;
    container.textContent = "";
  }
}

function watchRoot(ctx: FallbackContext): void {
  if (isBoardMounted()) { dismissFallback(ctx); return; }
  if (ctx.state.observer !== null || ctx.state.mode === "dismissed") return;
  const root = document.getElementById(ROOT_ID);
  if (root !== null && typeof MutationObserver === "function") {
    ctx.state.observer = new MutationObserver(() => { if (isBoardMounted()) dismissFallback(ctx); });
    ctx.state.observer.observe(root, { childList: true });
  }
}

function scheduleFailureGrace(ctx: FallbackContext): void {
  const { state } = ctx;
  if (state.mode === "dismissed" || state.mode === "failed" || state.graceTimer !== null) return;
  state.graceTimer = window.setTimeout(() => { state.graceTimer = null; showFailed(ctx); }, RUNTIME_ERROR_GRACE_MS);
}

function showFailed(ctx: FallbackContext): void {
  const { state } = ctx;
  if (state.mode === "dismissed" || state.mode === "failed") return;
  if (isBoardMounted()) { dismissFallback(ctx); return; }
  watchRoot(ctx);
  const container = ensureFallbackContainer();
  if (container === null) { scheduleFailureGrace(ctx); return; }
  state.mode = "failed";
  clearTimers(state);
  ctx.detachListeners();
  const card = buildFailureCard(FAILURE_COPY[resolveLocale()], (btn) => { triggerReload(state, btn); });
  presentCard(container, "alert", card);
}

function showSlow(ctx: FallbackContext): void {
  const { state } = ctx;
  if (state.mode !== "idle") return;
  if (isBoardMounted()) { dismissFallback(ctx); return; }
  watchRoot(ctx);
  const container = ensureFallbackContainer();
  if (container === null) {
    state.bootTimer = window.setTimeout(() => { onBootTimeout(ctx); }, RUNTIME_ERROR_GRACE_MS);
    return;
  }
  state.mode = "slow";
  presentCard(container, "status", buildCardShell(SLOW_COPY[resolveLocale()]));
  state.hardTimeoutTimer = window.setTimeout(() => { showFailed(ctx); }, SLOW_BOOT_MAX_MS - BOOT_TIMEOUT_MS);
}

function onBootTimeout(ctx: FallbackContext): void {
  ctx.state.bootTimer = null;
  if (ctx.state.mode !== "idle") return;
  if (isBoardMounted()) { dismissFallback(ctx); return; }
  if (isMainScriptDownloading(ctx.state)) showSlow(ctx);
  else showFailed(ctx);
}

function handleWindowError(ctx: FallbackContext, event: Event): void {
  const { state } = ctx;
  if (state.mode === "dismissed" || state.mode === "failed") return;
  if (isMainScriptElement(event.target)) {
    state.mainScriptErrored = true;
    showFailed(ctx);
  } else if (!(event.target instanceof Element)) {
    state.runtimeErrored = true;
    if (!isBoardMounted()) scheduleFailureGrace(ctx);
  }
}

function attachListeners(ctx: FallbackContext): void {
  const onError = (event: Event): void => { handleWindowError(ctx, event); };
  const onRejection = (): void => {
    if (ctx.state.mode === "dismissed" || ctx.state.mode === "failed") return;
    ctx.state.runtimeErrored = true;
    if (!isBoardMounted()) scheduleFailureGrace(ctx);
  };
  const onDocLoad = (event: Event): void => {
    if (!isMainScriptElement(event.target)) return;
    ctx.state.mainScriptLoaded = true;
    if (ctx.state.mode === "slow" && !isBoardMounted()) scheduleFailureGrace(ctx);
  };
  const onWinLoad = (): void => {
    ctx.state.windowLoaded = true;
    if (ctx.state.mode === "slow" && !isBoardMounted()) scheduleFailureGrace(ctx);
  };
  const onReady = (): void => { watchRoot(ctx); };
  const onReset = (): void => { dismissFallback(ctx); };

  window.addEventListener("error", onError, true);
  window.addEventListener("unhandledrejection", onRejection);
  window.addEventListener("load", onWinLoad);
  window.addEventListener(RESET_EVENT, onReset);
  document.addEventListener("load", onDocLoad, true);
  document.addEventListener("readystatechange", onReady);
  document.addEventListener("DOMContentLoaded", onReady);
  ctx.detachListeners = (): void => {
    window.removeEventListener("error", onError, true);
    window.removeEventListener("unhandledrejection", onRejection);
    window.removeEventListener("load", onWinLoad);
    window.removeEventListener(RESET_EVENT, onReset);
    document.removeEventListener("load", onDocLoad, true);
    document.removeEventListener("readystatechange", onReady);
    document.removeEventListener("DOMContentLoaded", onReady);
  };
}

function installBootFallback(): void {
  window.dispatchEvent(new Event(RESET_EVENT));
  const ctx: FallbackContext = { state: createInitialState(), detachListeners: () => undefined };
  const dismiss = (): void => { dismissFallback(ctx); };
  Reflect.set(window, DISMISS_GLOBAL_KEY, dismiss);
  if (isBoardMounted()) { dismiss(); return; }
  watchRoot(ctx);
  attachListeners(ctx);
  ctx.state.bootTimer = window.setTimeout(() => { onBootTimeout(ctx); }, BOOT_TIMEOUT_MS);
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  installBootFallback();
}
