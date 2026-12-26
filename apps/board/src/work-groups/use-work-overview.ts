import type { AgentId, ProjectGroup, ProjectId } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MainStageOverviewModel } from "../agents/sidebar/MainStageSubpage.tsx";
import type { BoardConnectionState, BoardStoreSnapshot } from "../agents/state/board-store.ts";
import { classifyApiError, type BoardApiClientBundle } from "../shared/api/api-client.ts";
import { subscribeDocumentVisibility } from "../shared/api/foreground-wake.ts";
import type { WorkOverviewPageProps } from "./WorkOverviewPage.tsx";
import { formatBlockCount } from "./work-overview-text.ts";

const DEFAULT_GITHUB_REFRESH_SECONDS = 60;
const REFRESH_DEBOUNCE_MS = 250;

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
  readonly waitingCountText: LocalizedText | null;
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

function resolveRefreshDelayMs(state: OverviewState): number {
  const seconds = state.status === "ready" ? (state.data.githubRefreshSeconds ?? DEFAULT_GITHUB_REFRESH_SECONDS) : DEFAULT_GITHUB_REFRESH_SECONDS;
  return seconds * 1_000;
}

function useOverviewFetcher(params: {
  readonly enabled: boolean;
  readonly apiBundle: BoardApiClientBundle;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}) {
  const { enabled, apiBundle } = params;
  const [state, setState] = useState<OverviewState>({ status: "loading" });
  const stateRef = useRef<OverviewState>(state);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const callbacksRef = useRef({ onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch });
  const enabledRef = useRef(enabled);

  useEffect(() => {
    stateRef.current = state;
    callbacksRef.current = { onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch };
    enabledRef.current = enabled;
  });

  const clearDebounce = useCallback((): void => {
    if (debounceTimerRef.current !== null) {
      globalThis.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const clearPoll = useCallback((): void => {
    if (pollTimerRef.current !== null) {
      globalThis.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const runFetchRef = useRef<() => void>(() => undefined);

  const schedulePoll = useCallback((nextState: OverviewState): void => {
    clearPoll();
    if (!enabledRef.current) return;
    pollTimerRef.current = globalThis.setTimeout(() => {
      pollTimerRef.current = null;
      runFetchRef.current();
    }, resolveRefreshDelayMs(nextState));
  }, [clearPoll]);

  const applyOverviewFailure = useCallback((signal: AbortSignal, seq: number, code: ReturnType<typeof classifyApiError>): void => {
    if (signal.aborted || requestSeqRef.current !== seq) return;
    if (code === "UNAUTHORIZED") {
      callbacksRef.current.onUnauthorized();
      return;
    }
    if (code === "CONTRACT_VERSION_MISMATCH") {
      callbacksRef.current.onVersionMismatch();
      return;
    }
    const next: OverviewState = { status: "error", isRefreshing: false };
    stateRef.current = next;
    setState(next);
    schedulePoll(next);
  }, [schedulePoll]);

  const runFetch = useCallback((): void => {
    if (!enabledRef.current) return;
    clearDebounce();
    clearPoll();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    apiBundle.client.workGroups
      .overview(undefined, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        const next: OverviewState = { status: "ready", data, isRefreshing: false };
        stateRef.current = next;
        setState(next);
        schedulePoll(next);
      })
      .catch((err: unknown) => {
        applyOverviewFailure(controller.signal, seq, classifyApiError(err));
      });
  }, [apiBundle, applyOverviewFailure, clearDebounce, clearPoll, schedulePoll]);

  useEffect(() => {
    runFetchRef.current = runFetch;
  }, [runFetch]);

  const scheduleRefresh = useCallback((): void => {
    if (!enabledRef.current) return;
    clearDebounce();
    debounceTimerRef.current = globalThis.setTimeout(() => {
      debounceTimerRef.current = null;
      runFetchRef.current();
    }, REFRESH_DEBOUNCE_MS);
  }, [clearDebounce]);

  const retry = useCallback((): void => {
    setState((prev) => (prev.status === "loading" ? prev : { ...prev, isRefreshing: true }));
    runFetchRef.current();
  }, []);

  useEffect(() => {
    if (!enabled) {
      clearDebounce();
      clearPoll();
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    runFetch();
    return () => {
      clearDebounce();
      clearPoll();
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [clearDebounce, clearPoll, enabled, runFetch]);

  return { state, retry, scheduleRefresh };
}

export function useWorkOverview(params: UseWorkOverviewParams): WorkOverviewController {
  const { enabled, locale, apiBundle, snapshot, onOpenAgent, onOpenIssue, onUnauthorized, onVersionMismatch } = params;
  const { state, retry, scheduleRefresh } = useOverviewFetcher({ enabled, apiBundle, onUnauthorized, onVersionMismatch });

  const waitingSignature = useMemo(() => buildWaitingSignature(snapshot.projects), [snapshot.projects]);
  const prevInboxRef = useRef(snapshot.inboxSyncTrigger);
  const prevHasSnapshotRef = useRef(snapshot.hasSnapshot);
  const prevWaitingRef = useRef(waitingSignature);
  const prevConnRef = useRef<BoardConnectionState | null>(null);
  const wasHiddenRef = useRef(false);

  useEffect(() => {
    const isInitialSnapshot = !prevHasSnapshotRef.current && snapshot.hasSnapshot;
    const inboxChanged = snapshot.inboxSyncTrigger !== prevInboxRef.current;
    const waitingChanged = !isInitialSnapshot && waitingSignature !== prevWaitingRef.current;
    const reconnected = isReconnected(prevConnRef.current, snapshot.connectionState);
    prevHasSnapshotRef.current = snapshot.hasSnapshot;
    prevInboxRef.current = snapshot.inboxSyncTrigger;
    prevWaitingRef.current = waitingSignature;
    prevConnRef.current = snapshot.connectionState;
    if (enabled && (inboxChanged || waitingChanged || reconnected)) {
      scheduleRefresh();
    }
  }, [enabled, scheduleRefresh, snapshot.connectionState, snapshot.hasSnapshot, snapshot.inboxSyncTrigger, waitingSignature]);

  useEffect(() => {
    if (!enabled) return;
    return subscribeDocumentVisibility((hidden) => {
      if (hidden) {
        wasHiddenRef.current = true;
      } else if (wasHiddenRef.current) {
        wasHiddenRef.current = false;
        scheduleRefresh();
      }
    });
  }, [enabled, scheduleRefresh]);

  const waitingCountText = useMemo<LocalizedText | null>(() => {
    if (!enabled || state.status === "loading") return null;
    return state.status === "ready" ? formatBlockCount(locale, state.data.waiting) : t(locale, "quota.account_unavailable");
  }, [enabled, locale, state]);

  const stageModel = useMemo<MainStageOverviewModel>(
    () => ({ state, onOpenAgent, onOpenIssue, onRetry: retry }),
    [onOpenAgent, onOpenIssue, retry, state],
  );

  return { waitingCountText, stageModel };
}
