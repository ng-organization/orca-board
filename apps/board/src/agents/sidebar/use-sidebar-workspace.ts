import {
  parseJson,
  type AgentId,
  type ProjectGroup,
  type ProjectId,
  type TerminalId,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { z } from "zod";
import type { SelectedIssueTarget } from "../../gh/issues/use-issue-detail.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { findProjectIdForSelection, type ProjectTreeSection } from "../tree/terminal-tree.ts";
import {
  isIssueTargetInScope, resolveEffectiveProjectId, type SidebarTabId, type SidebarTabsPanelProps,
} from "./SidebarTabStrip.tsx";

export type WorkspaceSelection =
  | { readonly kind: "agent"; readonly agentId: AgentId }
  | { readonly kind: "terminal"; readonly terminalId: TerminalId };

const EXPANDED_PROJECTS_STORAGE_KEY = "orca-board.expanded-projects";
const PersistedExpandMapSchema = z.record(z.string(), z.boolean());

type StorageResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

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

function tryReadPersistedMap(): StorageResult<Readonly<Record<string, boolean>>> {
  try {
    const raw = globalThis.localStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY);
    return { ok: true, value: raw === null ? {} : parseJson(raw, PersistedExpandMapSchema) };
  } catch (err: unknown) {
    return { ok: false, reason: formatErrorReason(err) };
  }
}

function tryWritePersistedMap(overrides: Readonly<Record<string, boolean>>): StorageResult<true> {
  try {
    globalThis.localStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify(overrides));
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatErrorReason(err) };
  }
}

function readPersistedProjectOverrides(): Readonly<Record<string, boolean>> {
  const res = tryReadPersistedMap();
  return res.ok ? res.value : {};
}

function writePersistedProjectOverrides(overrides: Readonly<Record<string, boolean>>): void {
  void tryWritePersistedMap(overrides);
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

export interface SidebarTabsHookInput {
  readonly locale: Locale;
  readonly projects: readonly ProjectGroup[];
  readonly apiBundle: BoardApiClientBundle;
  readonly referenceNowMs: number;
  readonly isWideViewport: boolean;
  readonly selection: WorkspaceSelection | null;
  readonly onClearSelection: () => void;
  readonly onCloseDevices?: (() => void) | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onCloseDrawer: () => void;
}

export interface SidebarTabsController extends Omit<SidebarTabsPanelProps, "renderConversations"> {
  readonly setSelectedIssue: (next: SelectedIssueTarget | null) => void;
  readonly closeIssueDetail: () => void;
}

export function useSidebarTabsState(input: SidebarTabsHookInput): SidebarTabsController {
  const [activeTab, setActiveTab] = useState<SidebarTabId>("conversations");
  const [filterProjectId, setFilterProjectId] = useState<ProjectId | null>(null);
  const [rawSelectedIssue, setRawSelectedIssue] = useState<SelectedIssueTarget | null>(null);
  const selectedProjectId = resolveEffectiveProjectId(input.projects, filterProjectId);
  const selectedIssue =
    rawSelectedIssue !== null && isIssueTargetInScope(input.projects, selectedProjectId, rawSelectedIssue)
      ? rawSelectedIssue : null;
  if (rawSelectedIssue !== null && selectedIssue === null) setRawSelectedIssue(null);
  const { isWideViewport, selection, onClearSelection, onCloseDevices, onCloseDrawer, onUnauthorized } = input;
  useEffect(() => {
    if (!isWideViewport && selectedIssue !== null && selection !== null) onClearSelection();
  }, [isWideViewport, onClearSelection, selectedIssue, selection]);
  const handleUnauthorized = useCallback((): void => { setRawSelectedIssue(null); onUnauthorized(); }, [onUnauthorized]);
  const handleSelectProjectId = useCallback((nextProjectId: ProjectId | null): void => {
    setFilterProjectId(nextProjectId);
    setRawSelectedIssue((prev) => (prev !== null && nextProjectId !== null && prev.projectId !== nextProjectId ? null : prev));
  }, []);
  const handleSelectIssue = useCallback((target: SelectedIssueTarget): void => {
    onCloseDrawer(); onCloseDevices?.(); setRawSelectedIssue(target);
    if (!isWideViewport && selection !== null) onClearSelection();
  }, [isWideViewport, onClearSelection, onCloseDevices, onCloseDrawer, selection]);
  const closeIssueDetail = useCallback((): void => {
    setRawSelectedIssue(null);
    if (!isWideViewport && selection !== null) onClearSelection();
  }, [isWideViewport, onClearSelection, selection]);
  return {
    activeTab, onSelectTab: setActiveTab, locale: input.locale, projects: input.projects,
    selectedProjectId, onSelectProjectId: handleSelectProjectId,
    selectedIssue, onSelectIssue: handleSelectIssue, setSelectedIssue: setRawSelectedIssue, closeIssueDetail,
    apiBundle: input.apiBundle, referenceNowMs: input.referenceNowMs,
    onUnauthorized: handleUnauthorized, onVersionMismatch: input.onVersionMismatch,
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
