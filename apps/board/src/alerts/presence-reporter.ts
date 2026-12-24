import {
  ReportPresenceInputSchema,
  type ReportPresenceInput,
} from "@orca-board/contract";

export interface PresenceReporterDeps {
  reportPresence(input: ReportPresenceInput): Promise<unknown>;
  readonly initialSwVersion?: string | undefined;
}

export interface PresenceReporter {
  start(): void;
  stop(): void;
  setSwVersion(swVersion: string): void;
  recordInteraction(): void;
  handleVisibilityChange(): void;
}

type ReportOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

interface ReporterState {
  readonly deps: PresenceReporterDeps;
  active: boolean;
  swVersion: string | undefined;
  lastVisibleSentAt: number | null;
  lastInteractionAt: number | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

const INTERACTION_THROTTLE_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 50_000;

function formatFailureReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isDocumentVisible(): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  return document.visibilityState !== "hidden" && !document.hidden;
}

async function runPresenceReport(
  deps: PresenceReporterDeps,
  input: ReportPresenceInput,
): Promise<ReportOutcome> {
  try {
    await deps.reportPresence(ReportPresenceInputSchema.parse(input));
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatFailureReason(err) };
  }
}

function dispatchReport(
  deps: PresenceReporterDeps,
  input: ReportPresenceInput,
): void {
  runPresenceReport(deps, input).catch((err: unknown) =>
    formatFailureReason(err),
  );
}

function clearFlushTimer(state: ReporterState): void {
  if (state.flushTimer !== null) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
}

function clearAllTimers(state: ReporterState): void {
  clearFlushTimer(state);
  if (state.heartbeatTimer !== null) {
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }
}

function buildVisiblePayload(state: ReporterState): ReportPresenceInput {
  return {
    visible: true,
    ...(state.lastInteractionAt !== null
      ? { interactedAt: new Date(state.lastInteractionAt).toISOString() }
      : {}),
    ...(state.swVersion !== undefined ? { swVersion: state.swVersion } : {}),
  };
}

function ensureHeartbeat(state: ReporterState): void {
  if (!state.active || state.heartbeatTimer !== null) {
    return;
  }
  state.heartbeatTimer = setInterval(() => {
    if (!state.active || !isDocumentVisible()) {
      clearAllTimers(state);
      return;
    }
    sendVisibleNow(state);
  }, HEARTBEAT_INTERVAL_MS);
}

function sendVisibleNow(state: ReporterState): void {
  clearFlushTimer(state);
  state.lastVisibleSentAt = Date.now();
  dispatchReport(state.deps, buildVisiblePayload(state));
  ensureHeartbeat(state);
}

function sendHiddenNow(state: ReporterState): void {
  clearAllTimers(state);
  dispatchReport(state.deps, {
    visible: false,
    ...(state.swVersion !== undefined ? { swVersion: state.swVersion } : {}),
  });
}

function recordInteractionOnState(state: ReporterState): void {
  if (!state.active || !isDocumentVisible()) {
    return;
  }
  const now = Date.now();
  state.lastInteractionAt = now;
  if (
    state.lastVisibleSentAt === null ||
    now - state.lastVisibleSentAt >= INTERACTION_THROTTLE_MS
  ) {
    sendVisibleNow(state);
    return;
  }
  if (state.flushTimer === null) {
    const remaining = Math.max(
      0,
      INTERACTION_THROTTLE_MS - (now - state.lastVisibleSentAt),
    );
    state.flushTimer = setTimeout(() => {
      state.flushTimer = null;
      if (!state.active || !isDocumentVisible()) {
        return;
      }
      sendVisibleNow(state);
    }, remaining);
  }
}

function bindPresenceDomListeners(
  onVisibilityChange: () => void,
  onPageHide: () => void,
  onPageShow: (event: Event) => void,
): () => void {
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
  }
  return () => {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    }
  };
}

export function createPresenceReporter(
  deps: PresenceReporterDeps,
): PresenceReporter {
  const initialVersion =
    deps.initialSwVersion !== undefined && deps.initialSwVersion.trim().length > 0
      ? deps.initialSwVersion.trim()
      : undefined;
  const state: ReporterState = {
    deps, active: false, swVersion: initialVersion,
    lastVisibleSentAt: null, lastInteractionAt: null, heartbeatTimer: null, flushTimer: null,
  };
  let unbindDom: (() => void) | null = null;

  const handleVisibilityChange = (): void => {
    if (!state.active) return;
    if (isDocumentVisible()) sendVisibleNow(state);
    else sendHiddenNow(state);
  };
  const onPageHide = (): void => {
    if (state.active) sendHiddenNow(state);
  };
  const onPageShow = (event: Event): void => {
    if (state.active && Reflect.get(event, "persisted") === true && isDocumentVisible()) {
      sendVisibleNow(state);
    }
  };

  return {
    start() {
      if (state.active) return;
      state.active = true;
      unbindDom = bindPresenceDomListeners(handleVisibilityChange, onPageHide, onPageShow);
      if (isDocumentVisible()) sendVisibleNow(state);
    },
    stop() {
      if (!state.active) return;
      state.active = false;
      clearAllTimers(state);
      unbindDom?.();
      unbindDom = null;
    },
    setSwVersion(nextVersion: string) {
      const trimmed = nextVersion.trim();
      if (trimmed.length === 0 || state.swVersion === trimmed) return;
      state.swVersion = trimmed;
      if (state.active && isDocumentVisible()) sendVisibleNow(state);
    },
    recordInteraction: () => { recordInteractionOnState(state); },
    handleVisibilityChange,
  };
}
