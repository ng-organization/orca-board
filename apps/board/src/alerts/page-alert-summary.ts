import type { AgentId, AgentSummary, ProjectGroup } from "@orca-board/contract";
import type { MessageKey } from "@orca-board/i18n";
import type { MainStagePage } from "../agents/sidebar/MainStageSubpage.tsx";
import type { WorkspaceSelection } from "../agents/sidebar/use-sidebar-workspace.ts";

export type PageAlertAttentionStatus = "waiting" | "error";

export interface PageAlertAttentionItem {
  readonly agentId: AgentId;
  readonly agent: AgentSummary;
  readonly status: PageAlertAttentionStatus;
}

export type PageAlertDismissedSnapshot = ReadonlyMap<AgentId, PageAlertAttentionStatus>;

export type PageAlertSummaryModel =
  | {
      readonly kind: "single";
      readonly item: PageAlertAttentionItem;
    }
  | {
      readonly kind: "multiple";
      readonly waitingCount: number;
      readonly errorCount: number;
    };

/** Action button copy keys retired from visible summary buttons in #1157 Plan A. */
export const RETIRED_PAGE_ALERT_ACTION_KEYS = [
  "board.page_alert_open",
  "board.page_alert_dismiss",
] as const satisfies readonly MessageKey[];

export const EMPTY_DISMISSED_SNAPSHOT: PageAlertDismissedSnapshot = new Map();

function attentionRank(status: PageAlertAttentionStatus): number {
  return status === "waiting" ? 2 : 1;
}

function isAttentionStatus(
  status: AgentSummary["status"],
): status is PageAlertAttentionStatus {
  return status === "waiting" || status === "error";
}

export function resolveCurrentVisibleAgentId(params: {
  readonly activeMainPage: MainStagePage | null;
  readonly hasDevicesView?: boolean;
  readonly selection: WorkspaceSelection | null;
}): AgentId | null {
  if (params.activeMainPage !== null || params.hasDevicesView === true) return null;
  return params.selection?.kind === "agent" ? params.selection.agentId : null;
}

export function isNarrowOverviewPage(params: {
  readonly isWideViewport: boolean;
  readonly activeMainPage: MainStagePage | null;
  readonly hasDevicesView?: boolean;
  readonly selection: WorkspaceSelection | null;
}): boolean {
  return (
    !params.isWideViewport &&
    params.activeMainPage === null &&
    params.hasDevicesView !== true &&
    params.selection === null
  );
}

export function collectOtherAttentionItems(
  projects: readonly ProjectGroup[],
  currentVisibleAgentId: AgentId | null,
): readonly PageAlertAttentionItem[] {
  const items: PageAlertAttentionItem[] = [];
  for (const group of projects) {
    for (const agent of group.agents) {
      if (agent.id === currentVisibleAgentId) continue;
      if (isAttentionStatus(agent.status)) {
        items.push({ agentId: agent.id, agent, status: agent.status });
      }
    }
  }
  return items;
}

function collectActiveAttentionById(
  projects: readonly ProjectGroup[],
): ReadonlyMap<AgentId, PageAlertAttentionStatus> {
  const active = new Map<AgentId, PageAlertAttentionStatus>();
  for (const group of projects) {
    for (const agent of group.agents) {
      if (isAttentionStatus(agent.status)) active.set(agent.id, agent.status);
    }
  }
  return active;
}

function hasUncoveredAttentionItem(
  prev: PageAlertDismissedSnapshot,
  otherItems: readonly PageAlertAttentionItem[],
): boolean {
  for (const item of otherItems) {
    const dismissedStatus = prev.get(item.agentId);
    if (
      dismissedStatus === undefined ||
      attentionRank(item.status) > attentionRank(dismissedStatus)
    ) {
      return true;
    }
  }
  return false;
}

export function reconcileDismissedSnapshot(
  prev: PageAlertDismissedSnapshot,
  projects: readonly ProjectGroup[],
  otherItems: readonly PageAlertAttentionItem[],
): PageAlertDismissedSnapshot {
  if (prev.size === 0) return prev;
  if (hasUncoveredAttentionItem(prev, otherItems)) {
    return EMPTY_DISMISSED_SNAPSHOT;
  }
  const activeById = collectActiveAttentionById(projects);
  let changed = false;
  const next = new Map<AgentId, PageAlertAttentionStatus>();
  for (const [agentId, dismissedStatus] of prev) {
    const currentStatus = activeById.get(agentId);
    if (currentStatus === undefined || attentionRank(currentStatus) > attentionRank(dismissedStatus)) {
      changed = true;
    } else {
      next.set(agentId, currentStatus);
      if (currentStatus !== dismissedStatus) changed = true;
    }
  }
  if (!changed) return prev;
  return next.size === 0 ? EMPTY_DISMISSED_SNAPSHOT : next;
}

export function createDismissedSnapshot(
  otherItems: readonly PageAlertAttentionItem[],
): PageAlertDismissedSnapshot {
  if (otherItems.length === 0) return EMPTY_DISMISSED_SNAPSHOT;
  return new Map(otherItems.map((item) => [item.agentId, item.status]));
}

export function buildPageAlertSummary(
  otherItems: readonly PageAlertAttentionItem[],
  dismissed: PageAlertDismissedSnapshot,
): PageAlertSummaryModel | null {
  if (otherItems.length === 0 || dismissed.size > 0) return null;
  if (otherItems.length === 1) {
    const [single] = otherItems;
    return single !== undefined ? { kind: "single", item: single } : null;
  }
  let waitingCount = 0;
  let errorCount = 0;
  for (const item of otherItems) {
    if (item.status === "waiting") waitingCount += 1;
    else errorCount += 1;
  }
  return { kind: "multiple", waitingCount, errorCount };
}
