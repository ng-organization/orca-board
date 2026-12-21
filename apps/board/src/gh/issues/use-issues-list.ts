import {
  ListIssuesOutputSchema,
  type GithubUnavailableReason,
  type IssueGroup,
  type ProjectId,
} from "@orca-board/contract";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  classifyApiError,
  extractGithubUnavailableReason,
  extractInternalErrorDetail,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";

export interface IssuesProjectOption {
  readonly id: ProjectId;
  readonly name: string;
}

export type IssuesFetchFailure =
  | { readonly kind: "github"; readonly reason: GithubUnavailableReason }
  | { readonly kind: "api"; readonly code: BoardApiErrorCode; readonly detail?: InternalErrorDetail | null | undefined };

export type IssuesProjectEntryState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly groups: readonly IssueGroup[];
      readonly truncated: boolean;
      readonly isRefreshing: boolean;
    }
  | {
      readonly status: "error";
      readonly failure: IssuesFetchFailure;
      readonly isRefreshing: boolean;
    };

interface ScopedIssuesState {
  readonly scopeKey: string;
  readonly byProjectId: Readonly<Record<string, IssuesProjectEntryState>>;
}

export interface IssuesAuthCallbacks {
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export function dispatchIssuesAuthFailure(
  failure: IssuesFetchFailure,
  auth: IssuesAuthCallbacks,
): boolean {
  if (failure.kind !== "api") return false;
  if (failure.code === "UNAUTHORIZED") {
    auth.onUnauthorized();
    return true;
  }
  if (failure.code === "CONTRACT_VERSION_MISMATCH") {
    auth.onVersionMismatch();
    return true;
  }
  return false;
}

type ProjectFetchOutcome =
  | {
      readonly ok: true;
      readonly groups: readonly IssueGroup[];
      readonly truncated: boolean;
    }
  | { readonly ok: false; readonly failure: IssuesFetchFailure };

const LOADING_ENTRY: IssuesProjectEntryState = { status: "loading" };

export function classifyIssuesError(err: unknown): IssuesFetchFailure {
  const ghReason = extractGithubUnavailableReason(err);
  if (ghReason !== null) {
    return { kind: "github", reason: ghReason };
  }
  const code = classifyApiError(err);
  if (code === "GITHUB_UNAVAILABLE") {
    return { kind: "github", reason: "failed" };
  }
  return { kind: "api", code, detail: extractInternalErrorDetail(err) };
}

async function fetchProjectIssuesSafe(
  apiBundle: BoardApiClientBundle,
  projectId: ProjectId,
): Promise<ProjectFetchOutcome> {
  try {
    const raw = await apiBundle.client.issues.list({ projectId });
    const parsed = ListIssuesOutputSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, failure: { kind: "api", code: "INTERNAL_ERROR" } };
    }
    return {
      ok: true,
      groups: parsed.data.groups,
      truncated: parsed.data.truncated,
    };
  } catch (err: unknown) {
    return { ok: false, failure: classifyIssuesError(err) };
  }
}

function markEntryRefreshing(
  entry: IssuesProjectEntryState | undefined,
): IssuesProjectEntryState {
  if (entry === undefined || entry.status === "loading") {
    return LOADING_ENTRY;
  }
  return { ...entry, isRefreshing: true };
}

function upsertScopedEntry(
  prev: ScopedIssuesState,
  forScopeKey: string,
  projectId: ProjectId,
  nextEntry: IssuesProjectEntryState,
): ScopedIssuesState {
  const currentMap = prev.scopeKey === forScopeKey ? prev.byProjectId : {};
  return {
    scopeKey: forScopeKey,
    byProjectId: {
      ...currentMap,
      [projectId]: nextEntry,
    },
  };
}

function markProjectsRefreshing(
  prev: ScopedIssuesState,
  forScopeKey: string,
  projectIds: readonly ProjectId[],
): ScopedIssuesState {
  const currentMap = prev.scopeKey === forScopeKey ? prev.byProjectId : {};
  const nextMap: Record<string, IssuesProjectEntryState> = { ...currentMap };
  for (const projectId of projectIds) {
    nextMap[projectId] = markEntryRefreshing(currentMap[projectId]);
  }
  return { scopeKey: forScopeKey, byProjectId: nextMap };
}

function applyProjectFetchOutcome(
  outcome: ProjectFetchOutcome,
  forScopeKey: string,
  projectId: ProjectId,
  auth: IssuesAuthCallbacks,
  setScopedState: Dispatch<SetStateAction<ScopedIssuesState>>,
): void {
  if (outcome.ok) {
    setScopedState((prev) =>
      upsertScopedEntry(prev, forScopeKey, projectId, {
        status: "ready",
        groups: outcome.groups,
        truncated: outcome.truncated,
        isRefreshing: false,
      }),
    );
    return;
  }
  if (dispatchIssuesAuthFailure(outcome.failure, auth)) {
    return;
  }
  setScopedState((prev) =>
    upsertScopedEntry(prev, forScopeKey, projectId, {
      status: "error",
      failure: outcome.failure,
      isRefreshing: false,
    }),
  );
}

interface FetchTracker {
  mounted: boolean;
  activeScope: string;
  readonly seqByProject: Map<ProjectId, number>;
  targetIds: readonly ProjectId[];
  auth: IssuesAuthCallbacks;
}

function startTrackedProjectFetch(
  apiBundle: BoardApiClientBundle,
  projectId: ProjectId,
  forScopeKey: string,
  tracker: FetchTracker,
  setScopedState: Dispatch<SetStateAction<ScopedIssuesState>>,
): void {
  const seq = (tracker.seqByProject.get(projectId) ?? 0) + 1;
  tracker.seqByProject.set(projectId, seq);

  const onSettled = (outcome: ProjectFetchOutcome): void => {
    if (
      !tracker.mounted ||
      tracker.activeScope !== forScopeKey ||
      tracker.seqByProject.get(projectId) !== seq
    ) {
      return;
    }
    applyProjectFetchOutcome(outcome, forScopeKey, projectId, tracker.auth, setScopedState);
  };

  fetchProjectIssuesSafe(apiBundle, projectId).then(
    onSettled,
    (err: unknown) => {
      onSettled({ ok: false, failure: classifyIssuesError(err) });
    },
  );
}

function selectTargetProjects(
  projects: readonly IssuesProjectOption[],
  selectedProjectId: ProjectId | null,
): readonly IssuesProjectOption[] {
  return selectedProjectId === null
    ? projects
    : projects.filter((project) => project.id === selectedProjectId);
}

function computeIsBusy(
  targetProjects: readonly IssuesProjectOption[],
  entriesById: Readonly<Record<string, IssuesProjectEntryState>>,
): boolean {
  return targetProjects.some((project) => {
    const entry = entriesById[project.id] ?? LOADING_ENTRY;
    return entry.status === "loading" || entry.isRefreshing;
  });
}

export interface UseIssuesListParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly projects: readonly IssuesProjectOption[];
  readonly selectedProjectId: ProjectId | null;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export interface IssuesListController {
  readonly targetProjects: readonly IssuesProjectOption[];
  readonly entriesById: Readonly<Record<string, IssuesProjectEntryState>>;
  readonly isBusy: boolean;
  readonly refreshAll: () => void;
  readonly retryProject: (projectId: ProjectId) => void;
}

/**
 * Loads grouped GitHub issues per `remote_repo` project on mount, on project
 * filter changes, on full refresh, and on per-project retry.
 */
export function useIssuesList(params: UseIssuesListParams): IssuesListController {
  const { apiBundle, projects, selectedProjectId, onUnauthorized, onVersionMismatch } = params;
  const targetProjects = useMemo(
    () => selectTargetProjects(projects, selectedProjectId),
    [projects, selectedProjectId],
  );
  const scopeKey = useMemo(
    () => `${selectedProjectId ?? "*"}\0${targetProjects.map((p) => p.id).join("\0")}`,
    [selectedProjectId, targetProjects],
  );
  const [scopedState, setScopedState] = useState<ScopedIssuesState>(() => ({
    scopeKey,
    byProjectId: {},
  }));
  const trackerRef = useRef<FetchTracker>({
    mounted: true,
    activeScope: scopeKey,
    seqByProject: new Map(),
    targetIds: targetProjects.map((p) => p.id),
    auth: { onUnauthorized, onVersionMismatch },
  });

  useEffect(() => {
    const tracker = trackerRef.current;
    tracker.mounted = true;
    return () => {
      tracker.mounted = false;
    };
  }, []);

  useEffect(() => {
    trackerRef.current.auth = { onUnauthorized, onVersionMismatch };
    trackerRef.current.targetIds = targetProjects.map((p) => p.id);
  }, [onUnauthorized, onVersionMismatch, targetProjects]);

  useEffect(() => {
    trackerRef.current.activeScope = scopeKey;
    for (const projectId of trackerRef.current.targetIds) {
      startTrackedProjectFetch(apiBundle, projectId, scopeKey, trackerRef.current, setScopedState);
    }
  }, [apiBundle, scopeKey]);

  const refreshAll = useCallback((): void => {
    const ids = trackerRef.current.targetIds;
    if (ids.length === 0) return;
    setScopedState((prev) => markProjectsRefreshing(prev, scopeKey, ids));
    for (const projectId of ids) {
      startTrackedProjectFetch(apiBundle, projectId, scopeKey, trackerRef.current, setScopedState);
    }
  }, [apiBundle, scopeKey]);

  const retryProject = useCallback(
    (projectId: ProjectId): void => {
      setScopedState((prev) => markProjectsRefreshing(prev, scopeKey, [projectId]));
      startTrackedProjectFetch(apiBundle, projectId, scopeKey, trackerRef.current, setScopedState);
    },
    [apiBundle, scopeKey],
  );

  const entriesById = scopedState.scopeKey === scopeKey ? scopedState.byProjectId : {};
  const isBusy = computeIsBusy(targetProjects, entriesById);
  return { targetProjects, entriesById, isBusy, refreshAll, retryProject };
}
