import type { AgentId, ProjectGroup, ProjectId, TerminalId } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PinnedBoardItem } from "../../conversation/pin/pinned-items.ts";
import type { SelectedIssueTarget } from "../../gh/issues/use-issue-detail.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { findProjectIdForSelection, type ProjectTreeSection } from "../tree/terminal-tree.ts";
import {
  isIssueTargetInScope, resolveEffectiveProjectId, type SidebarTabId, type SidebarTabsPanelProps,
} from "./SidebarTabStrip.tsx";

export type WorkspaceSelection =
  | { readonly kind: "agent"; readonly agentId: AgentId }
  | { readonly kind: "terminal"; readonly terminalId: TerminalId };

export function toggleIdInSet(prev: ReadonlySet<string>, toggleId: string): ReadonlySet<string> {
  const next = new Set(prev);
  if (next.has(toggleId)) next.delete(toggleId); else next.add(toggleId);
  return next;
}

function addIdToSet(prev: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (prev.has(id)) return prev;
  const next = new Set(prev); next.add(id); return next;
}

function selectionKeyOf(selection: WorkspaceSelection | null): string | null {
  if (selection === null) return null;
  return selection.kind === "agent" ? `agent:${selection.agentId}` : `terminal:${selection.terminalId}`;
}

export function useSidebarProjectExpandState(
  sections: readonly ProjectTreeSection[],
  pinnedItems: readonly PinnedBoardItem[],
  selection: WorkspaceSelection | null,
): {
  readonly expandedProjectIds: ReadonlySet<string>;
  readonly toggleProject: (projectId: ProjectId) => void;
} {
  const [expandedProjectIds, setExpandedProjectIds] = useState<ReadonlySet<string>>(() => new Set());
  const [hasSeededInitial, setHasSeededInitial] = useState<boolean>(false);
  const [prevSelectionKey, setPrevSelectionKey] = useState<string | null>(null);
  const selectionKey = selectionKeyOf(selection);
  const ownerProjectId = useMemo(
    () => (selection === null ? null : findProjectIdForSelection(sections, selection)),
    [sections, selection],
  );
  if (!hasSeededInitial && sections.length > 0) {
    setHasSeededInitial(true);
    if (selection === null && pinnedItems.length === 0) {
      const initialSection = sections.find((s) => s.project.kind !== "other") ?? sections[0];
      if (initialSection !== undefined) setExpandedProjectIds((prev) => addIdToSet(prev, initialSection.project.id));
    }
  }
  if (selectionKey === null && prevSelectionKey !== null) {
    setPrevSelectionKey(null);
  } else if (selectionKey !== null && ownerProjectId !== null && selectionKey !== prevSelectionKey) {
    setPrevSelectionKey(selectionKey);
    if (!expandedProjectIds.has(ownerProjectId)) setExpandedProjectIds((prev) => addIdToSet(prev, ownerProjectId));
  }
  const toggleProject = useCallback((projectId: ProjectId): void => {
    setExpandedProjectIds((prev) => toggleIdInSet(prev, projectId));
  }, []);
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
