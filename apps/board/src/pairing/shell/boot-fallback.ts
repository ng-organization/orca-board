import { enShellRecovery, zhCnShellRecovery } from "@orca-board/i18n";
import { readBrowserStorageItem } from "../../shared/shell/safe-storage.ts";

const ROOT_ID = "orca-board-root";
const FALLBACK_ID = "orca-board-boot-fallback";
const LOCALE_KEY = "orca-board.locale";
const SHELL_CACHE_PREFIX = "orca-board-shell:";
const DISMISS_GLOBAL_KEY = "__ORCA_BOOT_FALLBACK_DISMISS__";
const MAIN_SCRIPT_SELECTOR = 'script[type="module"][src*="/assets/index-"]';
const HEALTH_PROBE_PATH = "/health";
const BOOT_TIMEOUT_MS = 10_000;
const SLOW_BOOT_MAX_MS = 120_000;
const HEALTH_PROBE_TIMEOUT_MS = 3_000;
const RUNTIME_ERROR_GRACE_MS = 50;
const CACHE_CLEAR_TIMEOUT_MS = 3_000;

type FallbackLocale = "zh-CN" | "en";
type FailureKind = "failed" | "unreachable";
type FallbackMode = "idle" | "slow" | FailureKind | "dismissed";

interface SlowCopy { readonly heading: string; readonly body: string }
interface FailureCopy extends SlowCopy { readonly action: string }
interface CacheClearResult { readonly ok: boolean; readonly reason: string | null }

interface FallbackState {
  mode: FallbackMode; reloading: boolean;
  mainScriptLoaded: boolean; mainScriptErrored: boolean; windowLoaded: boolean; runtimeErrored: boolean;
  bootTimer: number | null; hardTimeoutTimer: number | null; graceTimer: number | null;
  probeTimer: number | null; probeController: AbortController | null; observer: MutationObserver | null;
}

interface FallbackContext { readonly state: FallbackState; detachListeners: () => void }

const dict = (locale: FallbackLocale): typeof zhCnShellRecovery | typeof enShellRecovery =>
  locale === "en" ? enShellRecovery : zhCnShellRecovery;

function readSlowCopy(locale: FallbackLocale): SlowCopy {
  const d = dict(locale);
  return { heading: d["shell_recovery.slow_boot_heading"], body: d["shell_recovery.slow_boot_body"] };
}

function readFailureCopy(locale: FallbackLocale, kind: FailureKind): FailureCopy {
  const d = dict(locale);
  return kind === "unreachable"
    ? { heading: d["shell_recovery.unreachable_heading"], body: d["shell_recovery.unreachable_boot_body"], action: d["shell_recovery.reload_action"] }
    : { heading: d["shell_recovery.boot_heading"], body: d["shell_recovery.boot_body"], action: d["shell_recovery.reload_action"] };
}

const formatError = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isNavigatorOffline = (): boolean => typeof navigator !== "undefined" && !navigator.onLine;
const isTerminalMode = (mode: FallbackMode): boolean => mode === "dismissed" || mode === "failed" || mode === "unreachable";

function isFetchNetworkError(err: unknown): boolean {
  return err instanceof TypeError || (typeof err === "object" && err !== null && "name" in err && err.name === "TypeError");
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
  return !state.mainScriptLoaded && !state.mainScriptErrored && !state.runtimeErrored && !state.windowLoaded;
}

function clearShellCachesOnly(): Promise<CacheClearResult> {
  if (typeof caches === "undefined" || typeof caches.keys !== "function") {
    return Promise.resolve({ ok: true, reason: null });
  }
  return caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key.startsWith(SHELL_CACHE_PREFIX)).map((key) => caches.delete(key))))
    .then(() => ({ ok: true, reason: null }), (err: unknown) => ({ ok: false, reason: formatError(err) }));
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

function cancelHealthProbe(state: FallbackState): void {
  state.probeTimer = clearTimer(state.probeTimer);
  const controller = state.probeController;
  state.probeController = null;
  if (controller !== null && !controller.signal.aborted) controller.abort();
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
  card.append(heading, desc);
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
  cancelHealthProbe(state);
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
    (err: unknown) => { button.dataset["cacheClearError"] = formatError(err); navigate(); },
  );
}

function createInitialState(): FallbackState {
  return {
    mode: "idle", reloading: false, mainScriptLoaded: false, mainScriptErrored: false, windowLoaded: false, runtimeErrored: false,
    bootTimer: null, hardTimeoutTimer: null, graceTimer: null, probeTimer: null, probeController: null, observer: null,
  };
}

function dismissFallback(ctx: FallbackContext): void {
  if (ctx.state.mode === "dismissed") return;
  ctx.state.mode = "dismissed";
  cancelHealthProbe(ctx.state);
  clearTimers(ctx.state);
  ctx.detachListeners();
  ctx.state.observer?.disconnect();
  ctx.state.observer = null;
  const container = document.getElementById(FALLBACK_ID);
  if (container !== null) { container.hidden = true; container.textContent = ""; }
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

function scheduleFailureGrace(ctx: FallbackContext, kind: FailureKind = "failed", probe = false): void {
  const { state } = ctx;
  if (isTerminalMode(state.mode) || state.graceTimer !== null) return;
  state.graceTimer = window.setTimeout(() => { state.graceTimer = null; presentFailure(ctx, kind, probe); }, RUNTIME_ERROR_GRACE_MS);
}

function handleHealthProbeError(ctx: FallbackContext, controller: AbortController | null, didTimeout: () => boolean, err: unknown): void {
  const { state } = ctx;
  if (state.probeController !== controller) return;
  state.probeTimer = clearTimer(state.probeTimer);
  state.probeController = null;
  if (state.reloading || state.mode === "dismissed" || state.mode === "unreachable") return;
  if (isBoardMounted()) { dismissFallback(ctx); return; }
  const aborted = controller !== null && controller.signal.aborted;
  if (isNavigatorOffline() || (!didTimeout() && !aborted && isFetchNetworkError(err))) presentFailure(ctx, "unreachable");
}

function startHealthProbe(ctx: FallbackContext): void {
  const { state } = ctx;
  cancelHealthProbe(state);
  if (isNavigatorOffline()) { presentFailure(ctx, "unreachable"); return; }
  if (typeof window.fetch !== "function") return;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timedOut = false;
  state.probeController = controller;
  state.probeTimer = window.setTimeout(() => {
    state.probeTimer = null;
    timedOut = true;
    if (controller !== null && !controller.signal.aborted) controller.abort();
    else if (isNavigatorOffline()) handleHealthProbeError(ctx, controller, () => timedOut, new Error("offline"));
  }, HEALTH_PROBE_TIMEOUT_MS);
  const init: RequestInit = controller === null ? { cache: "no-store" } : { cache: "no-store", signal: controller.signal };
  window.fetch(HEALTH_PROBE_PATH, init).then(
    () => { if (state.probeController === controller) { state.probeTimer = clearTimer(state.probeTimer); state.probeController = null; } },
    (err: unknown) => { handleHealthProbeError(ctx, controller, () => timedOut, err); },
  );
}

function presentFailure(ctx: FallbackContext, kind: FailureKind = "failed", probe = false): void {
  const { state } = ctx;
  const resolvedKind: FailureKind = isNavigatorOffline() ? "unreachable" : kind;
  const blocked = state.reloading || state.mode === "dismissed" || state.mode === "unreachable" || (resolvedKind === "failed" && state.mode === "failed");
  if (blocked) return;
  if (isBoardMounted()) { dismissFallback(ctx); return; }
  watchRoot(ctx);
  const container = ensureFallbackContainer();
  if (container === null) { scheduleFailureGrace(ctx, resolvedKind, probe); return; }
  state.mode = resolvedKind;
  cancelHealthProbe(state);
  clearTimers(state);
  ctx.detachListeners();
  presentCard(container, "alert", buildFailureCard(readFailureCopy(resolveLocale(), resolvedKind), (btn) => { triggerReload(state, btn); }));
  if (probe && resolvedKind === "failed") startHealthProbe(ctx);
}

function showSlow(ctx: FallbackContext): void {
  const { state } = ctx;
  if (state.mode !== "idle") return;
  if (isBoardMounted()) { dismissFallback(ctx); return; }
  if (isNavigatorOffline()) { presentFailure(ctx, "unreachable"); return; }
  watchRoot(ctx);
  const container = ensureFallbackContainer();
  if (container === null) { state.bootTimer = window.setTimeout(() => { onBootTimeout(ctx); }, RUNTIME_ERROR_GRACE_MS); return; }
  state.mode = "slow";
  presentCard(container, "status", buildCardShell(readSlowCopy(resolveLocale())));
  state.hardTimeoutTimer = window.setTimeout(() => { presentFailure(ctx); }, SLOW_BOOT_MAX_MS - BOOT_TIMEOUT_MS);
  startHealthProbe(ctx);
}

function onBootTimeout(ctx: FallbackContext): void {
  ctx.state.bootTimer = null;
  if (ctx.state.mode !== "idle") return;
  if (isBoardMounted()) { dismissFallback(ctx); return; }
  if (isMainScriptDownloading(ctx.state)) showSlow(ctx);
  else presentFailure(ctx, "failed", true);
}

function handleWindowError(ctx: FallbackContext, event: Event): void {
  const { state } = ctx;
  if (isTerminalMode(state.mode)) return;
  if (isMainScriptElement(event.target)) {
    state.mainScriptErrored = true;
    presentFailure(ctx, "failed", true);
  } else if (!(event.target instanceof Element)) {
    state.runtimeErrored = true;
    if (!isBoardMounted()) scheduleFailureGrace(ctx);
  }
}

function attachListeners(ctx: FallbackContext): void {
  const onError = (event: Event): void => { handleWindowError(ctx, event); };
  const onRejection = (): void => {
    if (!isTerminalMode(ctx.state.mode)) { ctx.state.runtimeErrored = true; if (!isBoardMounted()) scheduleFailureGrace(ctx); }
  };
  const onDocLoad = (event: Event): void => {
    if (isMainScriptElement(event.target)) { ctx.state.mainScriptLoaded = true; if (ctx.state.mode === "slow" && !isBoardMounted()) scheduleFailureGrace(ctx); }
  };
  const onWinLoad = (): void => { ctx.state.windowLoaded = true; if (ctx.state.mode === "slow" && !isBoardMounted()) scheduleFailureGrace(ctx); };
  const onReady = (): void => { watchRoot(ctx); };
  window.addEventListener("error", onError, true);
  window.addEventListener("unhandledrejection", onRejection);
  window.addEventListener("load", onWinLoad);
  document.addEventListener("load", onDocLoad, true);
  document.addEventListener("readystatechange", onReady);
  document.addEventListener("DOMContentLoaded", onReady);
  ctx.detachListeners = (): void => {
    window.removeEventListener("error", onError, true);
    window.removeEventListener("unhandledrejection", onRejection);
    window.removeEventListener("load", onWinLoad);
    document.removeEventListener("load", onDocLoad, true);
    document.removeEventListener("readystatechange", onReady);
    document.removeEventListener("DOMContentLoaded", onReady);
  };
}

function installBootFallback(): void {
  const previous: unknown = Reflect.get(window, DISMISS_GLOBAL_KEY);
  if (typeof previous === "function") Reflect.apply(previous, undefined, []);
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
