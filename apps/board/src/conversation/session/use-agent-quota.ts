import {
  GetAgentQuotaOutputSchema,
  type AgentId,
  type GetAgentQuotaOutput,
} from "@orca-board/contract";
import { useEffect, useRef, useState, type RefObject } from "react";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
import { subscribeForegroundReturn } from "../../shared/api/foreground-wake.ts";

const LIVE_REFETCH_DEBOUNCE_MS = 250;

/** Why the last fetch brought nothing; the page's own state, never part of the quota data the server gives. */
export type AgentQuotaFetchFailure = "backend_unreachable" | "backend_error";
export interface ScopedAgentQuotaFailure { readonly agentId: AgentId; readonly failure: AgentQuotaFetchFailure }

export interface UseAgentQuotaParams {
  readonly agentId: AgentId | null;
  readonly modelId: string | null;
  readonly enabled: boolean;
  readonly telemetryRefreshKey?: number;
  readonly detailsOpenNonce?: number;
  readonly apiBundle: BoardApiClientBundle;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  /** Called with every finished fetch: the failure, or `null` once a fetch succeeds. Must be a stable function. */
  readonly onFetchFailureChange?: (failure: ScopedAgentQuotaFailure | null) => void;
}

interface ScopedAgentQuota { readonly agentId: AgentId; readonly data: GetAgentQuotaOutput }
interface AuthCallbacks { readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void }
interface LastOutcome { readonly agentId: AgentId; readonly refetchOnLiveSignal: boolean }
type TimerHandle = ReturnType<typeof globalThis.setTimeout>;

type AgentQuotaFetchOutcome =
  | { readonly ok: true; readonly data: GetAgentQuotaOutput }
  | { readonly ok: false; readonly aborted: boolean; readonly code: BoardApiErrorCode | null };

async function fetchAgentQuotaSafe(
  apiBundle: BoardApiClientBundle,
  agentId: AgentId,
  modelId: string | null,
  signal: AbortSignal,
): Promise<AgentQuotaFetchOutcome> {
  try {
    const raw = await apiBundle.client.quota.forAgent(
      { agentId, ...(modelId !== null ? { modelId } : {}) },
      { signal },
    );
    const parsed = GetAgentQuotaOutputSchema.safeParse(raw);
    return parsed.success
      ? { ok: true, data: parsed.data }
      : { ok: false, aborted: false, code: "INTERNAL_ERROR" };
  } catch (err: unknown) {
    if (signal.aborted) return { ok: false, aborted: true, code: null };
    return { ok: false, aborted: false, code: classifyApiError(err) };
  }
}

function dispatchAgentQuotaOutcome(
  agentId: AgentId,
  outcome: AgentQuotaFetchOutcome,
  auth: AuthCallbacks,
  onSuccess: (next: ScopedAgentQuota) => void,
): void {
  if (outcome.ok) { onSuccess({ agentId, data: outcome.data }); return; }
  if (outcome.code === "UNAUTHORIZED") auth.onUnauthorized();
  else if (outcome.code === "CONTRACT_VERSION_MISMATCH") auth.onVersionMismatch();
}

/** Self-reports change with every reply; anything not found out or not fetched may have recovered since. */
function shouldRefetchOnLiveSignal(outcome: AgentQuotaFetchOutcome): boolean {
  return !outcome.ok || outcome.data.status === "unavailable" || outcome.data.source === "session_self_reported";
}

function toScopedFailure(agentId: AgentId, outcome: AgentQuotaFetchOutcome): ScopedAgentQuotaFailure | null {
  if (outcome.ok) return null;
  return { agentId, failure: outcome.code === "NETWORK_ERROR" ? "backend_unreachable" : "backend_error" };
}

function clearTimerRef(timerRef: RefObject<TimerHandle | null>): void {
  if (timerRef.current !== null) {
    globalThis.clearTimeout(timerRef.current);
    timerRef.current = null;
  }
}

function useLiveQuotaRefetch(params: {
  readonly agentId: AgentId | null;
  readonly enabled: boolean;
  readonly telemetryRefreshKey: number;
  readonly detailsOpenNonce: number;
  readonly lastOutcomeRef: RefObject<LastOutcome | null>;
  readonly runFetchRef: RefObject<(() => void) | null>;
  readonly debounceTimerRef: RefObject<TimerHandle | null>;
}): void {
  const { agentId, enabled, telemetryRefreshKey, detailsOpenNonce, lastOutcomeRef, runFetchRef, debounceTimerRef } = params;
  const lastSignalsRef = useRef({ agentId, telemetryRefreshKey, detailsOpenNonce });

  useEffect(() => {
    const prev = lastSignalsRef.current;
    lastSignalsRef.current = { agentId, telemetryRefreshKey, detailsOpenNonce };
    if (!enabled || agentId === null || prev.agentId !== agentId) return;
    if (telemetryRefreshKey === prev.telemetryRefreshKey && detailsOpenNonce === prev.detailsOpenNonce) return;
    const last = lastOutcomeRef.current;
    if (last?.agentId !== agentId || !last.refetchOnLiveSignal) return;
    clearTimerRef(debounceTimerRef);
    const timer = globalThis.setTimeout(() => {
      debounceTimerRef.current = null;
      runFetchRef.current?.();
    }, LIVE_REFETCH_DEBOUNCE_MS);
    debounceTimerRef.current = timer;
    return () => {
      globalThis.clearTimeout(timer);
      if (debounceTimerRef.current === timer) debounceTimerRef.current = null;
    };
  }, [agentId, debounceTimerRef, detailsOpenNonce, enabled, lastOutcomeRef, runFetchRef, telemetryRefreshKey]);
}

export function useAgentQuota(params: UseAgentQuotaParams): GetAgentQuotaOutput | null {
  const { agentId, modelId, enabled, apiBundle, onFetchFailureChange, telemetryRefreshKey = 0, detailsOpenNonce = 0 } = params;
  const [scopedQuota, setScopedQuota] = useState<ScopedAgentQuota | null>(null);
  const authRef = useRef<AuthCallbacks>({ onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch });
  const lastOutcomeRef = useRef<LastOutcome | null>(null);
  const runFetchRef = useRef<(() => void) | null>(null);
  const debounceTimerRef = useRef<TimerHandle | null>(null);

  useEffect(() => {
    authRef.current = { onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch };
  });

  useEffect(() => {
    if (!enabled || agentId === null) { runFetchRef.current = null; return; }
    let activeController: AbortController | null = null;
    let requestSeq = 0;
    const runFetch = (): void => {
      clearTimerRef(debounceTimerRef);
      requestSeq += 1;
      const currentSeq = requestSeq;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const apply = (outcome: AgentQuotaFetchOutcome): void => {
        if (controller.signal.aborted || currentSeq !== requestSeq) return;
        lastOutcomeRef.current = { agentId, refetchOnLiveSignal: shouldRefetchOnLiveSignal(outcome) };
        onFetchFailureChange?.(toScopedFailure(agentId, outcome));
        dispatchAgentQuotaOutcome(agentId, outcome, authRef.current, setScopedQuota);
      };
      fetchAgentQuotaSafe(apiBundle, agentId, modelId, controller.signal).then(
        apply, (err: unknown) => { apply({ ok: false, aborted: controller.signal.aborted, code: classifyApiError(err) }); },
      );
    };
    runFetchRef.current = runFetch;
    runFetch();
    const unsubscribeForeground = subscribeForegroundReturn(runFetch);
    return () => {
      clearTimerRef(debounceTimerRef);
      unsubscribeForeground();
      runFetchRef.current = null;
      requestSeq += 1;
      activeController?.abort();
      activeController = null;
    };
  }, [agentId, apiBundle, enabled, modelId, onFetchFailureChange]);

  useLiveQuotaRefetch({ agentId, enabled, telemetryRefreshKey, detailsOpenNonce, lastOutcomeRef, runFetchRef, debounceTimerRef });
  return enabled && agentId !== null && scopedQuota?.agentId === agentId ? scopedQuota.data : null;
}
