import { parseJson, type ProjectId } from "@orca-board/contract";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import type { SelectedIssueTarget } from "./use-issue-detail.ts";

const ISSUES_EXPANDED_PROJECTS_STORAGE_KEY =
  "orca-board.issues.expanded-projects";

const StoredProjectIdListSchema = z.array(z.string());

type IssuesStorageOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function readStoredProjectIdList(): IssuesStorageOutcome<readonly string[]> {
  try {
    const raw = globalThis.localStorage.getItem(ISSUES_EXPANDED_PROJECTS_STORAGE_KEY);
    if (raw === null) {
      return { ok: true, value: [] };
    }
    return { ok: true, value: parseJson(raw, StoredProjectIdListSchema) };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function writeStoredProjectIdList(projectIds: ReadonlySet<string>): IssuesStorageOutcome<true> {
  try {
    globalThis.localStorage.setItem(
      ISSUES_EXPANDED_PROJECTS_STORAGE_KEY,
      JSON.stringify([...projectIds]),
    );
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function loadInitialPersistedIds(): ReadonlySet<string> {
  const outcome = readStoredProjectIdList();
  return outcome.ok ? new Set(outcome.value) : new Set();
}

function withAddedId(source: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (source.has(id)) return source;
  const next = new Set(source);
  next.add(id);
  return next;
}

function withDeletedId(source: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!source.has(id)) return source;
  const next = new Set(source);
  next.delete(id);
  return next;
}

function buildAutoExpandTrigger(
  selectedIssue: SelectedIssueTarget | null,
  showProjectSections: boolean,
): string | null {
  if (selectedIssue === null) return null;
  const mode = showProjectSections ? "all" : "single";
  return `${mode}\0${selectedIssue.projectId}\0${String(selectedIssue.number)}`;
}

interface UseIssuesExpandedProjectsOptions {
  readonly selectedIssue: SelectedIssueTarget | null;
  readonly showProjectSections: boolean;
}

interface IssuesExpandedProjectsController {
  readonly expandedProjectIds: ReadonlySet<string>;
  readonly toggleProject: (projectId: ProjectId) => void;
}

/**
 * Manages per-device expanded project IDs on the Issues "All projects" view,
 * defaulting to collapsed, persisting user toggles in `localStorage`, and
 * auto-expanding the project containing an actively selected issue.
 */
export function useIssuesExpandedProjects(
  options: UseIssuesExpandedProjectsOptions,
): IssuesExpandedProjectsController {
  const { selectedIssue, showProjectSections } = options;
  const [persistedIds, setPersistedIds] = useState<ReadonlySet<string>>(loadInitialPersistedIds);
  const [autoIds, setAutoIds] = useState<ReadonlySet<string>>(() =>
    selectedIssue === null ? new Set() : new Set([selectedIssue.projectId]),
  );
  const trigger = buildAutoExpandTrigger(selectedIssue, showProjectSections);
  const [prevTrigger, setPrevTrigger] = useState<string | null>(trigger);

  if (trigger !== prevTrigger) {
    setPrevTrigger(trigger);
    if (selectedIssue !== null && !autoIds.has(selectedIssue.projectId)) {
      setAutoIds(withAddedId(autoIds, selectedIssue.projectId));
    }
  }

  const lastSavedRef = useRef<ReadonlySet<string>>(persistedIds);
  useEffect(() => {
    if (lastSavedRef.current === persistedIds) return;
    lastSavedRef.current = persistedIds;
    void writeStoredProjectIdList(persistedIds);
  }, [persistedIds]);

  const expandedProjectIds = useMemo(() => {
    if (autoIds.size === 0) return persistedIds;
    const merged = new Set(persistedIds);
    for (const id of autoIds) merged.add(id);
    return merged;
  }, [autoIds, persistedIds]);

  const toggleProject = useCallback(
    (projectId: ProjectId): void => {
      const isCurrentlyOpen = expandedProjectIds.has(projectId);
      if (isCurrentlyOpen) {
        setPersistedIds((prev) => withDeletedId(prev, projectId));
        setAutoIds((prev) => withDeletedId(prev, projectId));
      } else {
        setPersistedIds((prev) => withAddedId(prev, projectId));
      }
    },
    [expandedProjectIds],
  );

  return { expandedProjectIds, toggleProject };
}
