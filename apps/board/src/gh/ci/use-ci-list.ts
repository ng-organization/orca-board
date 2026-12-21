import {
  ListCiOutputSchema,
  type CiProject,
  type ProjectId,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";

export interface UseCiListParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly selectedProjectId: ProjectId | null;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export type CiListState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly projects: readonly CiProject[];
      readonly isRefreshing: boolean;
    }
  | {
      readonly status: "error";
      readonly errorCode: BoardApiErrorCode;
      readonly errorDetail: InternalErrorDetail | null;
      readonly isRefreshing: boolean;
    };

export interface CiListController {
  readonly state: CiListState;
  readonly refresh: () => void;
}

interface CiFetchCallbacks {
  onUnauthorized: () => void;
  onVersionMismatch: () => void;
}

type CiFetchOutcome =
  | { readonly ok: true; readonly projects: readonly CiProject[] }
  | { readonly ok: false; readonly code: BoardApiErrorCode; readonly detail: InternalErrorDetail | null };

async function fetchCiListSafe(
  apiBundle: BoardApiClientBundle,
  projectId: ProjectId | null,
): Promise<CiFetchOutcome> {
  try {
    const input = projectId !== null ? { projectId } : {};
    const raw = await apiBundle.client.ci.list(input);
    const parsed = ListCiOutputSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, code: "INTERNAL_ERROR", detail: null };
    }
    return { ok: true, projects: parsed.data.projects };
  } catch (err: unknown) {
    return { ok: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) };
  }
}

function transitionToRefreshing(prev: CiListState): CiListState {
  if (prev.status === "ready") return { ...prev, isRefreshing: true };
  if (prev.status === "error") return { ...prev, isRefreshing: true };
  return prev;
}

/**
 * Fetches CI runs and runners on mount, whenever `selectedProjectId` changes,
 * and on explicit manual `refresh()` calls. No periodic polling is performed.
 */
export function useCiList(params: UseCiListParams): CiListController {
  const { apiBundle, selectedProjectId } = params;
  const [state, setState] = useState<CiListState>({ status: "loading" });
  const [reloadTick, setReloadTick] = useState<number>(0);
  const requestSeqRef = useRef<number>(0);
  const callbacksRef = useRef<CiFetchCallbacks>({
    onUnauthorized: params.onUnauthorized,
    onVersionMismatch: params.onVersionMismatch,
  });

  useEffect(() => {
    callbacksRef.current.onUnauthorized = params.onUnauthorized;
    callbacksRef.current.onVersionMismatch = params.onVersionMismatch;
  });

  const refresh = useCallback((): void => {
    setState(transitionToRefreshing);
    setReloadTick((prev) => prev + 1);
  }, []);

  useEffect(() => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    let cancelled = false;

    const applyOutcome = (outcome: CiFetchOutcome): void => {
      if (cancelled || requestSeqRef.current !== seq) return;
      if (outcome.ok) {
        setState({ status: "ready", projects: outcome.projects, isRefreshing: false });
        return;
      }
      if (outcome.code === "UNAUTHORIZED") {
        callbacksRef.current.onUnauthorized();
        return;
      }
      if (outcome.code === "CONTRACT_VERSION_MISMATCH") {
        callbacksRef.current.onVersionMismatch();
        return;
      }
      setState({ status: "error", errorCode: outcome.code, errorDetail: outcome.detail, isRefreshing: false });
    };

    fetchCiListSafe(apiBundle, selectedProjectId).then(
      applyOutcome,
      (err: unknown) => {
        applyOutcome({ ok: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) });
      },
    );

    return () => {
      cancelled = true;
    };
  }, [apiBundle, selectedProjectId, reloadTick]);

  return { state, refresh };
}
