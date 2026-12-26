import {
  parseJson,
  type AgentId,
  type ProjectGroup,
  type ProjectId,
  type TerminalId,
} from "@orca-board/contract";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { z } from "zod";
import type { SelectedIssueTarget } from "../../gh/issues/use-issue-detail.ts";
import {
  readBrowserStorageItem,
  writeBrowserStorageItem,
  type StorageOpResult,
} from "../../shared/shell/safe-storage.ts";
import { findProjectIdForSelection, type ProjectTreeSection } from "../tree/terminal-tree.ts";
import { isIssueTargetInScope, resolveEffectiveProjectId } from "./SidebarProjectFilter.tsx";

export type WorkspaceSelection =
  | { readonly kind: "agent"; readonly agentId: AgentId }
  | { readonly kind: "terminal"; readonly terminalId: TerminalId };

const EXPANDED_PROJECTS_STORAGE_KEY = "orca-board.expanded-projects";
const PersistedExpandMapSchema = z.record(z.string(), z.boolean());

export function toggleIdInSet(prev: ReadonlySet<string>, toggleId: string): ReadonlySet<string> {
  const next = new Set(prev);
  if (next.has(toggleId)) next.delete(toggleId); else next.add(toggleId);
  return next;
}

function selectionKeyOf(selection: WorkspaceSelection | null): string | null {
  if (selection === null) return null;
  return selection.kind === "agent" ? `agent:${selection.agentId}` : `terminal:${selection.terminalId}`;
}

function formatErrorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function tryParsePersistedMap(raw: string): StorageOpResult<Readonly<Record<string, boolean>>> {
  try {
    return { ok: true, value: parseJson(raw, PersistedExpandMapSchema) };
  } catch (err: unknown) {
    return { ok: false, reason: formatErrorReason(err) };
  }
}

function readPersistedProjectOverrides(): Readonly<Record<string, boolean>> {
  const raw = readBrowserStorageItem("local", EXPANDED_PROJECTS_STORAGE_KEY);
  if (raw === null) return {};
  const res = tryParsePersistedMap(raw);
  return res.ok ? res.value : {};
}

function writePersistedProjectOverrides(overrides: Readonly<Record<string, boolean>>): void {
  writeBrowserStorageItem("local", EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify(overrides));
}

function defaultSectionExpanded(
  section: ProjectTreeSection,
  ownerProjectId: ProjectId | null,
): boolean {
  return section.hasPinned || section.project.id === ownerProjectId;
}

function isSectionExpanded(
  section: ProjectTreeSection,
  ownerProjectId: ProjectId | null,
  overrides: Readonly<Record<string, boolean>>,
): boolean {
  const manual = overrides[section.project.id];
  return manual !== undefined ? manual : defaultSectionExpanded(section, ownerProjectId);
}

function collectPinnedProjectIds(sections: readonly ProjectTreeSection[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const section of sections) if (section.hasPinned) out.add(section.project.id);
  return out;
}

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function omitOverrideKeys(
  overrides: Readonly<Record<string, boolean>>,
  keysToOmit: ReadonlySet<string>,
): Readonly<Record<string, boolean>> {
  return Object.fromEntries(
    Object.entries(overrides).filter(([key]) => !keysToOmit.has(key)),
  );
}

function clearCollapsedOverrides(
  overrides: Readonly<Record<string, boolean>>,
  ids: readonly string[],
): Readonly<Record<string, boolean>> | null {
  const blocked = ids.filter((id) => overrides[id] === false);
  if (blocked.length === 0) return null;
  return omitOverrideKeys(overrides, new Set(blocked));
}

function computeExpandedProjectIds(
  sections: readonly ProjectTreeSection[],
  ownerProjectId: ProjectId | null,
  overrides: Readonly<Record<string, boolean>>,
): ReadonlySet<string> {
  const expanded = new Set<string>();
  for (const section of sections) {
    if (isSectionExpanded(section, ownerProjectId, overrides)) expanded.add(section.project.id);
  }
  return expanded;
}

function toggleProjectOverride(
  sections: readonly ProjectTreeSection[],
  ownerProjectId: ProjectId | null,
  prev: Readonly<Record<string, boolean>>,
  projectId: ProjectId,
): Readonly<Record<string, boolean>> {
  const hit = sections.find((section) => section.project.id === projectId);
  const defaultOpen = hit !== undefined ? defaultSectionExpanded(hit, ownerProjectId) : false;
  const currentOpen = hit !== undefined ? isSectionExpanded(hit, ownerProjectId, prev) : (prev[projectId] ?? false);
  const nextOpen = !currentOpen;
  if (nextOpen === defaultOpen) return omitOverrideKeys(prev, new Set([projectId]));
  return { ...prev, [projectId]: nextOpen };
}

function usePersistProjectOverridesEffect(overrides: Readonly<Record<string, boolean>>): void {
  const lastPersistedRef = useRef<Readonly<Record<string, boolean>>>(overrides);
  useEffect(() => {
    if (lastPersistedRef.current === overrides) return;
    lastPersistedRef.current = overrides;
    writePersistedProjectOverrides(overrides);
  }, [overrides]);
}

interface SidebarProjectExpandOptions {
  readonly isAutoSelection?: boolean;
}

interface TrackedSelection {
  readonly key: string | null;
  readonly isAuto: boolean;
}

function resolveNewlyPinnedUpdate(
  sections: readonly ProjectTreeSection[],
  knownPinnedIds: ReadonlySet<string> | null,
): { readonly nextKnown: ReadonlySet<string>; readonly newlyPinned: readonly string[] } | null {
  if (sections.length === 0) return null;
  const currentPinned = collectPinnedProjectIds(sections);
  if (knownPinnedIds !== null && sameIdSet(knownPinnedIds, currentPinned)) return null;
  const newlyPinned = knownPinnedIds === null ? [] : [...currentPinned].filter((id) => !knownPinnedIds.has(id));
  return { nextKnown: currentPinned, newlyPinned };
}

function shouldCommitSelectionChange(
  prev: TrackedSelection,
  selectionKey: string | null,
  isAuto: boolean,
  ownerProjectId: ProjectId | null,
): boolean {
  const changed = selectionKey !== prev.key || (isAuto !== prev.isAuto && selectionKey !== null);
  return changed && (selectionKey === null || ownerProjectId !== null);
}

export function useSidebarProjectExpandState(
  sections: readonly ProjectTreeSection[],
  selection: WorkspaceSelection | null,
  options?: SidebarProjectExpandOptions,
): {
  readonly expandedProjectIds: ReadonlySet<string>;
  readonly toggleProject: (projectId: ProjectId) => void;
} {
  const isAuto = options?.isAutoSelection === true;
  const [overrides, setOverrides] = useState<Readonly<Record<string, boolean>>>(readPersistedProjectOverrides);
  const [prevSelection, setPrevSelection] = useState<TrackedSelection>(() => ({
    key: selectionKeyOf(selection),
    isAuto,
  }));
  const [knownPinnedIds, setKnownPinnedIds] = useState<ReadonlySet<string> | null>(null);
  const selectionKey = selectionKeyOf(selection);
  const ownerProjectId = useMemo(
    () => (selection === null ? null : findProjectIdForSelection(sections, selection)),
    [sections, selection],
  );
  const pinnedUpdate = resolveNewlyPinnedUpdate(sections, knownPinnedIds);
  if (pinnedUpdate !== null) {
    setKnownPinnedIds(pinnedUpdate.nextKnown);
    const cleared = clearCollapsedOverrides(overrides, pinnedUpdate.newlyPinned);
    if (cleared !== null) setOverrides(cleared);
  }
  if (shouldCommitSelectionChange(prevSelection, selectionKey, isAuto, ownerProjectId)) {
    setPrevSelection({ key: selectionKey, isAuto });
    const cleared = !isAuto && ownerProjectId !== null ? clearCollapsedOverrides(overrides, [ownerProjectId]) : null;
    if (cleared !== null) setOverrides(cleared);
  }
  usePersistProjectOverridesEffect(overrides);
  const expandedProjectIds = useMemo(
    () => computeExpandedProjectIds(sections, ownerProjectId, overrides),
    [ownerProjectId, overrides, sections],
  );
  const toggleProject = useCallback(
    (projectId: ProjectId): void => {
      setOverrides((prev) => toggleProjectOverride(sections, ownerProjectId, prev, projectId));
    },
    [ownerProjectId, sections],
  );
  return { expandedProjectIds, toggleProject };
}

interface SelectedIssueState {
  readonly target: SelectedIssueTarget;
  readonly returnToOverview: boolean;
}

interface MainSubpagesHookInput {
  readonly projects: readonly ProjectGroup[];
  readonly onUnauthorized: () => void;
  readonly onCloseDrawer: () => void;
  readonly onOpenMainPage?: (page: "overview" | "issues") => void;
}

export interface MainSubpagesController {
  readonly selectedProjectId: ProjectId | null;
  readonly onSelectProjectId: (nextProjectId: ProjectId | null) => void;
  readonly selectedIssue: SelectedIssueTarget | null;
  readonly onSelectIssue: (target: SelectedIssueTarget) => void;
  readonly openIssueFromOverview: (target: SelectedIssueTarget) => void;
  readonly setSelectedIssue: (next: SelectedIssueTarget | null) => void;
  readonly closeIssueDetail: () => void;
  readonly onUnauthorized: () => void;
}

export function useMainSubpagesState(input: MainSubpagesHookInput): MainSubpagesController {
  const [filterProjectId, setFilterProjectId] = useState<ProjectId | null>(null);
  const [rawSelectedIssue, setRawSelectedIssue] = useState<SelectedIssueState | null>(null);
  const returnToOverviewRef = useRef(false);
  const selectedProjectId = resolveEffectiveProjectId(input.projects, filterProjectId);
  const selectedIssue =
    rawSelectedIssue !== null &&
    (rawSelectedIssue.returnToOverview || isIssueTargetInScope(input.projects, selectedProjectId, rawSelectedIssue.target))
      ? rawSelectedIssue.target
      : null;
  if (rawSelectedIssue !== null && selectedIssue === null) setRawSelectedIssue(null);
  const { onCloseDrawer, onUnauthorized, onOpenMainPage } = input;
  const setSelectedIssue = useCallback((next: SelectedIssueTarget | null): void => {
    returnToOverviewRef.current = false;
    setRawSelectedIssue(next === null ? null : { target: next, returnToOverview: false });
  }, []);
  const handleUnauthorized = useCallback((): void => {
    returnToOverviewRef.current = false;
    setRawSelectedIssue(null);
    onUnauthorized();
  }, [onUnauthorized]);
  const handleSelectProjectId = useCallback((nextProjectId: ProjectId | null): void => {
    setFilterProjectId(nextProjectId);
    setRawSelectedIssue((prev) => {
      if (prev === null || nextProjectId === null || prev.target.projectId === nextProjectId) return prev;
      returnToOverviewRef.current = false;
      return null;
    });
  }, []);
  const handleSelectIssue = useCallback((target: SelectedIssueTarget): void => {
    onCloseDrawer();
    returnToOverviewRef.current = false;
    setRawSelectedIssue({ target, returnToOverview: false });
  }, [onCloseDrawer]);
  const openIssueFromOverview = useCallback((target: SelectedIssueTarget): void => {
    onCloseDrawer();
    setFilterProjectId(null);
    returnToOverviewRef.current = true;
    setRawSelectedIssue({ target, returnToOverview: true });
    onOpenMainPage?.("issues");
  }, [onCloseDrawer, onOpenMainPage]);
  const closeIssueDetail = useCallback((): void => {
    const shouldReturnToOverview = returnToOverviewRef.current;
    returnToOverviewRef.current = false;
    setRawSelectedIssue(null);
    if (shouldReturnToOverview) onOpenMainPage?.("overview");
  }, [onOpenMainPage]);
  return {
    selectedProjectId, onSelectProjectId: handleSelectProjectId,
    selectedIssue, onSelectIssue: handleSelectIssue, openIssueFromOverview, setSelectedIssue, closeIssueDetail,
    onUnauthorized: handleUnauthorized,
  };
}

export function usePendingSidebarRowFocus(
  selection: WorkspaceSelection | null,
  sidebarRef: RefObject<HTMLElement | null>,
  isWideViewport: boolean,
): () => void {
  const pendingRef = useRef(false);
  useEffect(() => {
    if (selection === null) { pendingRef.current = false; return; }
    if (!pendingRef.current || sidebarRef.current === null) return;
    pendingRef.current = false;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const selectedRow = sidebarRef.current.querySelector('[role="treeitem"][aria-selected="true"]');
    if (selectedRow instanceof HTMLElement) selectedRow.focus();
  }, [isWideViewport, selection, sidebarRef]);
  return () => { if (selection === null) pendingRef.current = true; };
}
