import {
  GetIssueOutputSchema,
  type IssueDetail,
  type ProjectId,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import {
  classifyIssuesError,
  dispatchIssuesAuthFailure,
  type IssuesAuthCallbacks,
  type IssuesFetchFailure,
} from "./use-issues-list.ts";

export interface SelectedIssueTarget {
  readonly projectId: ProjectId;
  readonly number: number;
}

export type IssueDetailEntryState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly detail: IssueDetail }
  | { readonly status: "error"; readonly failure: IssuesFetchFailure };

interface ScopedIssueDetailState {
  readonly targetKey: string;
  readonly entry: IssueDetailEntryState;
}

type DetailFetchOutcome =
  | { readonly ok: true; readonly detail: IssueDetail }
  | { readonly ok: false; readonly failure: IssuesFetchFailure };

const LOADING_DETAIL: IssueDetailEntryState = { status: "loading" };

function buildIssueTargetKey(target: SelectedIssueTarget): string {
  return `${target.projectId}\0${String(target.number)}`;
}

async function fetchIssueDetailSafe(
  apiBundle: BoardApiClientBundle,
  target: SelectedIssueTarget,
): Promise<DetailFetchOutcome> {
  try {
    const raw = await apiBundle.client.issues.get({
      projectId: target.projectId,
      number: target.number,
    });
    const parsed = GetIssueOutputSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, failure: { kind: "api", code: "INTERNAL_ERROR" } };
    }
    return { ok: true, detail: parsed.data };
  } catch (err: unknown) {
    return { ok: false, failure: classifyIssuesError(err) };
  }
}

function applyDetailFetchOutcome(
  outcome: DetailFetchOutcome,
  targetKey: string,
  auth: IssuesAuthCallbacks,
  setScopedState: (next: ScopedIssueDetailState) => void,
): void {
  if (outcome.ok) {
    setScopedState({ targetKey, entry: { status: "ready", detail: outcome.detail } });
    return;
  }
  if (!dispatchIssuesAuthFailure(outcome.failure, auth)) {
    setScopedState({ targetKey, entry: { status: "error", failure: outcome.failure } });
  }
}

export interface UseIssueDetailParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly target: SelectedIssueTarget;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export interface IssueDetailController {
  readonly entry: IssueDetailEntryState;
  readonly retry: () => void;
}

/**
 * Fetches a single GitHub issue detail (`issues.get`) for `target`, cancelling
 * stale requests on target switches and supporting explicit retry on failure.
 */
export function useIssueDetail(params: UseIssueDetailParams): IssueDetailController {
  const { apiBundle, target, onUnauthorized, onVersionMismatch } = params;
  const targetKey = buildIssueTargetKey(target);
  const [reloadNonce, setReloadNonce] = useState<number>(0);
  const [scopedState, setScopedState] = useState<ScopedIssueDetailState>(() => ({
    targetKey,
    entry: LOADING_DETAIL,
  }));
  const authRef = useRef<IssuesAuthCallbacks>({ onUnauthorized, onVersionMismatch });

  useEffect(() => {
    authRef.current = { onUnauthorized, onVersionMismatch };
  }, [onUnauthorized, onVersionMismatch]);

  useEffect(() => {
    let cancelled = false;
    const onSettled = (outcome: DetailFetchOutcome): void => {
      if (!cancelled) applyDetailFetchOutcome(outcome, targetKey, authRef.current, setScopedState);
    };
    fetchIssueDetailSafe(apiBundle, { projectId: target.projectId, number: target.number }).then(
      onSettled,
      (err: unknown) => { onSettled({ ok: false, failure: classifyIssuesError(err) }); },
    );
    return () => { cancelled = true; };
  }, [apiBundle, reloadNonce, target.number, target.projectId, targetKey]);

  const retry = useCallback((): void => {
    setScopedState({ targetKey, entry: LOADING_DETAIL });
    setReloadNonce((n) => n + 1);
  }, [targetKey]);

  const entry = scopedState.targetKey === targetKey ? scopedState.entry : LOADING_DETAIL;
  return { entry, retry };
}
