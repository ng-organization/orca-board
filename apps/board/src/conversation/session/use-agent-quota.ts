import {
  GetAgentQuotaOutputSchema,
  type AgentId,
  type GetAgentQuotaOutput,
} from "@orca-board/contract";
import { useEffect, useRef, useState } from "react";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
import { subscribeForegroundReturn } from "../../shared/api/foreground-wake.ts";

export interface UseAgentQuotaParams {
  readonly agentId: AgentId | null;
  readonly modelId: string | null;
  readonly enabled: boolean;
  readonly apiBundle: BoardApiClientBundle;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface ScopedAgentQuota {
  readonly agentId: AgentId;
  readonly data: GetAgentQuotaOutput;
}

interface AuthCallbacks {
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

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
    if (signal.aborted) {
      return { ok: false, aborted: true, code: null };
    }
    return { ok: false, aborted: false, code: classifyApiError(err) };
  }
}

function dispatchAgentQuotaOutcome(
  agentId: AgentId,
  outcome: AgentQuotaFetchOutcome,
  auth: AuthCallbacks,
  onSuccess: (next: ScopedAgentQuota) => void,
): void {
  if (outcome.ok) {
    onSuccess({ agentId, data: outcome.data });
    return;
  }
  if (outcome.code === "UNAUTHORIZED") {
    auth.onUnauthorized();
  } else if (outcome.code === "CONTRACT_VERSION_MISMATCH") {
    auth.onVersionMismatch();
  }
}

export function useAgentQuota(params: UseAgentQuotaParams): GetAgentQuotaOutput | null {
  const { agentId, modelId, enabled, apiBundle } = params;
  const [scopedQuota, setScopedQuota] = useState<ScopedAgentQuota | null>(null);
  const authRef = useRef<AuthCallbacks>({
    onUnauthorized: params.onUnauthorized,
    onVersionMismatch: params.onVersionMismatch,
  });

  useEffect(() => {
    authRef.current = {
      onUnauthorized: params.onUnauthorized,
      onVersionMismatch: params.onVersionMismatch,
    };
  });

  useEffect(() => {
    if (!enabled || agentId === null) return;
    let activeController: AbortController | null = null;
    let requestSeq = 0;

    const runFetch = (): void => {
      requestSeq += 1;
      const currentSeq = requestSeq;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const apply = (outcome: AgentQuotaFetchOutcome): void => {
        if (controller.signal.aborted || currentSeq !== requestSeq) return;
        dispatchAgentQuotaOutcome(agentId, outcome, authRef.current, setScopedQuota);
      };
      fetchAgentQuotaSafe(apiBundle, agentId, modelId, controller.signal).then(
        apply,
        (err: unknown) => {
          apply({ ok: false, aborted: controller.signal.aborted, code: classifyApiError(err) });
        },
      );
    };

    runFetch();
    const unsubscribeForeground = subscribeForegroundReturn(runFetch);
    return () => {
      unsubscribeForeground();
      requestSeq += 1;
      activeController?.abort();
      activeController = null;
    };
  }, [agentId, apiBundle, enabled, modelId]);

  return enabled && agentId !== null && scopedQuota?.agentId === agentId ? scopedQuota.data : null;
}
