import { contractParts, type AgentId, type ProjectGroup, type ProjectId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OverviewWaitingBadge } from "../agents/shell/MobileDrawerContext.tsx";
import type { MainStageOverviewModel } from "../agents/sidebar/MainStageSubpage.tsx";
import type { BoardConnectionState, BoardStoreSnapshot } from "../agents/state/board-store.ts";
import { classifyApiError, type BoardApiClientBundle } from "../shared/api/api-client.ts";
import { subscribeDocumentVisibility } from "../shared/api/foreground-wake.ts";
import { isWaitingLit } from "./WorkOverviewBlock.tsx";
import type { WorkOverviewPageProps } from "./WorkOverviewPage.tsx";
import { formatBlockCount } from "./work-overview-text.ts";

const { WorkOverviewSchema } = contractParts["work-groups/overview"].values;
const DEFAULT_GITHUB_REFRESH_SECONDS = 60;
const REFRESH_DEBOUNCE_MS = 250;
const REFRESH_MAX_WAIT_MS = 1_000;

type OverviewState = WorkOverviewPageProps["state"];

export interface UseWorkOverviewParams {
  readonly enabled: boolean;
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly snapshot: BoardStoreSnapshot;
  readonly onOpenAgent: (agentId: AgentId) => void;
  readonly onOpenIssue: (target: { readonly projectId: ProjectId; readonly number: number }) => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export interface WorkOverviewController {
  readonly waitingBadge: OverviewWaitingBadge | null;
  readonly stageModel: MainStageOverviewModel;
}

function buildWaitingSignature(projects: readonly ProjectGroup[]): string {
  const waiting: string[] = [];
  for (const group of projects) {
    for (const agent of group.agents) {
      if (agent.status === "waiting") waiting.push(`${agent.id}:${agent.waitingKind}`);
    }
  }
  waiting.sort();
  return waiting.join("|");
}

function isReconnected(prev: BoardConnectionState | null, next: BoardConnectionState): boolean {
  return (prev === "reconnecting" || prev === "offline") && next === "connected";
}

function nextStateAfterFailure(prev: OverviewState): OverviewState {
  if (prev.status === "ready") {
    return prev.isRefreshing ? { ...prev, isRefreshing: false } : prev;
  }
  return { status: "error", isRefreshing: false };
}

function useOverviewTimers(onFlush: () => void, onPoll: () => void) {
  const debounceTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const maxWaitTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const onFlushRef = useRef(onFlush);
  const onPollRef = useRef(onPoll);

  useEffect(() => {
    onFlushRef.current = onFlush;
    onPollRef.current = onPoll;
  });

  const clearCoalesce = useCallback((): void => {
    if (debounceTimerRef.current !== null) {
      globalThis.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (maxWaitTimerRef.current !== null) {
      globalThis.clearTimeout(maxWaitTimerRef.current);
      maxWaitTimerRef.current = null;
    }
  }, []);

  const clearPoll = useCallback((): void => {
    if (pollTimerRef.current !== null) {
      globalThis.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const scheduleCoalesced = useCallback((): void => {
    if (debounceTimerRef.current !== null) globalThis.clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = globalThis.setTimeout(() => {
      clearCoalesce();
      onFlushRef.current();
    }, REFRESH_DEBOUNCE_MS);
    maxWaitTimerRef.current ??= globalThis.setTimeout(() => {
      clearCoalesce();
      onFlushRef.current();
    }, REFRESH_MAX_WAIT_MS);
  }, [clearCoalesce]);

  const schedulePoll = useCallback((delayMs: number): void => {
    clearPoll();
    pollTimerRef.current = globalThis.setTimeout(() => {
      pollTimerRef.current = null;
      onPollRef.current();
    }, delayMs);
  }, [clearPoll]);

  return useMemo(
    () => ({ clearCoalesce, clearPoll, scheduleCoalesced, schedulePoll }),
    [clearCoalesce, clearPoll, scheduleCoalesced, schedulePoll],
  );
}

function useOverviewFetcher(params: {
  readonly enabled: boolean;
  readonly apiBundle: BoardApiClientBundle;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}) {
  const { enabled, apiBundle } = params;
  const [state, setState] = useState<OverviewState>({ status: "loading" });
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const refreshDelayMsRef = useRef(DEFAULT_GITHUB_REFRESH_SECONDS * 1_000);
  const callbacksRef = useRef({ onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch });
  const enabledRef = useRef(enabled);
  const runFetchRef = useRef<(abortInFlight: boolean) => void>(() => undefined);

  useEffect(() => {
    callbacksRef.current = { onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch };
    enabledRef.current = enabled;
  });

  const flushRefresh = useCallback((): void => {
    if (!enabledRef.current) return;
    if (inFlightRef.current) {
      pendingRefreshRef.current = true;
      return;
    }
    runFetchRef.current(false);
  }, []);

  const timers = useOverviewTimers(flushRefresh, () => { runFetchRef.current(true); });

  const settleAfterFetch = useCallback((): void => {
    inFlightRef.current = false;
    if (enabledRef.current && pendingRefreshRef.current) {
      pendingRefreshRef.current = false;
      runFetchRef.current(false);
      return;
    }
    if (enabledRef.current) timers.schedulePoll(refreshDelayMsRef.current);
  }, [timers]);

  const applyOverviewFailure = useCallback((signal: AbortSignal, seq: number, code: ReturnType<typeof classifyApiError>): void => {
    if (signal.aborted || requestSeqRef.current !== seq) return;
    if (code === "UNAUTHORIZED" || code === "CONTRACT_VERSION_MISMATCH") {
      timers.clearCoalesce();
      timers.clearPoll();
      inFlightRef.current = false;
      pendingRefreshRef.current = false;
      if (code === "UNAUTHORIZED") callbacksRef.current.onUnauthorized();
      else callbacksRef.current.onVersionMismatch();
      return;
    }
    setState(nextStateAfterFailure);
    settleAfterFetch();
  }, [settleAfterFetch, timers]);

  const runFetch = useCallback((abortInFlight: boolean): void => {
    if (!enabledRef.current) return;
    timers.clearCoalesce();
    timers.clearPoll();
    if (inFlightRef.current && !abortInFlight) {
      pendingRefreshRef.current = true;
      return;
    }
    if (abortInFlight) abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;
    pendingRefreshRef.current = false;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    timers.schedulePoll(refreshDelayMsRef.current);
    apiBundle.client.workGroups
      .overview(undefined, { signal: controller.signal })
      .then((rawData) => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        const parsed = WorkOverviewSchema.safeParse(rawData);
        if (!parsed.success) {
          applyOverviewFailure(controller.signal, seq, "INTERNAL_ERROR");
          return;
        }
        refreshDelayMsRef.current = (parsed.data.githubRefreshSeconds ?? DEFAULT_GITHUB_REFRESH_SECONDS) * 1_000;
        setState({ status: "ready", data: parsed.data, isRefreshing: false });
        settleAfterFetch();
      })
      .catch((err: unknown) => {
        applyOverviewFailure(controller.signal, seq, classifyApiError(err));
      });
  }, [apiBundle, applyOverviewFailure, settleAfterFetch, timers]);

  useEffect(() => {
    runFetchRef.current = runFetch;
  }, [runFetch]);

  const scheduleRefresh = useCallback((): void => {
    if (!enabledRef.current) return;
    timers.scheduleCoalesced();
  }, [timers]);

  const forceRefresh = useCallback((): void => {
    runFetchRef.current(true);
  }, []);

  const retry = useCallback((): void => {
    setState((prev) => (prev.status === "loading" ? prev : { ...prev, isRefreshing: true }));
    runFetchRef.current(true);
  }, []);

  useEffect(() => {
    const cancelPending = (): void => {
      timers.clearCoalesce();
      timers.clearPoll();
      inFlightRef.current = false;
      pendingRefreshRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
    if (!enabled) {
      cancelPending();
      return;
    }
    runFetch(true);
    return cancelPending;
  }, [enabled, runFetch, timers]);

  return { state, retry, scheduleRefresh, forceRefresh };
}

export function useWorkOverview(params: UseWorkOverviewParams): WorkOverviewController {
  const { enabled, locale, apiBundle, snapshot, onOpenAgent, onOpenIssue, onUnauthorized, onVersionMismatch } = params;
  const { state, retry, scheduleRefresh, forceRefresh } = useOverviewFetcher({ enabled, apiBundle, onUnauthorized, onVersionMismatch });

  const waitingSignature = useMemo(() => buildWaitingSignature(snapshot.projects), [snapshot.projects]);
  const prevInboxRef = useRef(snapshot.inboxSyncTrigger);
  const prevQuestionsRef = useRef(snapshot.questionsSyncTrigger);
  const prevHasSnapshotRef = useRef(snapshot.hasSnapshot);
  const prevWaitingRef = useRef(waitingSignature);
  const prevConnRef = useRef<BoardConnectionState | null>(null);
  const wasHiddenRef = useRef(false);

  useEffect(() => {
    const hasSettledSnapshot = prevHasSnapshotRef.current && snapshot.hasSnapshot;
    const inboxChanged = snapshot.inboxSyncTrigger !== prevInboxRef.current;
    const questionsChanged = hasSettledSnapshot && snapshot.questionsSyncTrigger !== prevQuestionsRef.current;
    const waitingChanged = hasSettledSnapshot && waitingSignature !== prevWaitingRef.current;
    const reconnected = isReconnected(prevConnRef.current, snapshot.connectionState);
    prevHasSnapshotRef.current = snapshot.hasSnapshot;
    prevInboxRef.current = snapshot.inboxSyncTrigger;
    prevQuestionsRef.current = snapshot.questionsSyncTrigger;
    prevWaitingRef.current = waitingSignature;
    prevConnRef.current = snapshot.connectionState;
    if (!enabled) return;
    if (reconnected) forceRefresh();
    else if (inboxChanged || questionsChanged || waitingChanged) scheduleRefresh();
  }, [
    enabled, forceRefresh, scheduleRefresh, snapshot.connectionState, snapshot.hasSnapshot,
    snapshot.inboxSyncTrigger, snapshot.questionsSyncTrigger, waitingSignature,
  ]);

  useEffect(() => {
    if (!enabled) return;
    return subscribeDocumentVisibility((hidden) => {
      if (hidden) {
        wasHiddenRef.current = true;
      } else if (wasHiddenRef.current) {
        wasHiddenRef.current = false;
        forceRefresh();
      }
    });
  }, [enabled, forceRefresh]);

  const waitingBadge = useMemo<OverviewWaitingBadge | null>(() => {
    if (!enabled || state.status === "loading") return null;
    if (state.status !== "ready") {
      return { text: t(locale, "quota.account_unavailable"), isLit: false };
    }
    return {
      text: formatBlockCount(locale, state.data.waiting),
      isLit: isWaitingLit("waiting", state.data.waiting),
    };
  }, [enabled, locale, state]);

  const stageModel = useMemo<MainStageOverviewModel>(
    () => ({ state, onOpenAgent, onOpenIssue, onRetry: retry }),
    [onOpenAgent, onOpenIssue, retry, state],
  );

  return { waitingBadge, stageModel };
}
