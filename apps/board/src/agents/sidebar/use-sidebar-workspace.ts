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

function isSectionExpanded(
  section: ProjectTreeSection,
  ownerProjectId: ProjectId | null,
  overrides: Readonly<Record<string, boolean>>,
): boolean {
  const manual = overrides[section.project.id];
  return manual !== undefined ? manual : (section.hasPinned || section.project.id === ownerProjectId);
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

function reopenCollapsedIds(
  overrides: Readonly<Record<string, boolean>>,
  ids: readonly string[],
): Readonly<Record<string, boolean>> | null {
  const blocked = ids.filter((id) => overrides[id] === false);
  if (blocked.length === 0) return null;
  const next: Record<string, boolean> = { ...overrides };
  for (const id of blocked) next[id] = true;
  return next;
}

export function useSidebarProjectExpandState(
  sections: readonly ProjectTreeSection[],
  selection: WorkspaceSelection | null,
): {
  readonly expandedProjectIds: ReadonlySet<string>;
  readonly toggleProject: (projectId: ProjectId) => void;
} {
  const [overrides, setOverrides] = useState<Readonly<Record<string, boolean>>>(readPersistedProjectOverrides);
  const [prevSelectionKey, setPrevSelectionKey] = useState<string | null>(null);
  const [knownPinnedIds, setKnownPinnedIds] = useState<ReadonlySet<string> | null>(null);
  const selectionKey = selectionKeyOf(selection);
  const ownerProjectId = useMemo(
    () => (selection === null ? null : findProjectIdForSelection(sections, selection)),
    [sections, selection],
  );
  if (sections.length > 0) {
    const currentPinned = collectPinnedProjectIds(sections);
    if (knownPinnedIds === null || !sameIdSet(knownPinnedIds, currentPinned)) {
      const newlyPinned = knownPinnedIds === null ? [] : [...currentPinned].filter((id) => !knownPinnedIds.has(id));
      setKnownPinnedIds(currentPinned);
      const reopened = reopenCollapsedIds(overrides, newlyPinned);
      if (reopened !== null) { setOverrides(reopened); writePersistedProjectOverrides(reopened); }
    }
  }
  if (selectionKey !== prevSelectionKey && (selectionKey === null || ownerProjectId !== null)) {
    setPrevSelectionKey(selectionKey);
    const reopened = ownerProjectId !== null ? reopenCollapsedIds(overrides, [ownerProjectId]) : null;
    if (reopened !== null) { setOverrides(reopened); writePersistedProjectOverrides(reopened); }
  }
  const expandedProjectIds = useMemo(() => {
    const expanded = new Set<string>();
    for (const s of sections) if (isSectionExpanded(s, ownerProjectId, overrides)) expanded.add(s.project.id);
    return expanded;
  }, [ownerProjectId, overrides, sections]);
  const toggleProject = useCallback((projectId: ProjectId): void => {
    setOverrides((prev) => {
      const hit = sections.find((s) => s.project.id === projectId);
      const current = hit !== undefined ? isSectionExpanded(hit, ownerProjectId, prev) : (prev[projectId] ?? false);
      const next = { ...prev, [projectId]: !current };
      writePersistedProjectOverrides(next);
      return next;
    });
  }, [ownerProjectId, sections]);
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
