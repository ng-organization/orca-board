import type {
  AgentId,
  AgentStatus,
  AgentSummary,
  AlertSeverity,
  AlertTriggeredItem,
  WaitingKind,
} from "@orca-board/contract";
import {
  computeAlertUnreadCounts,
  type AlertTriggeredDraft,
} from "./alert-payload-builder.ts";

export const SEVERITY_RANK: Readonly<Record<AlertSeverity, number>> = {
  new_reply: 1,
  error: 2,
  waiting: 3,
};

export interface MergeBuffer {
  enqueue(item: AlertTriggeredItem, severity: AlertSeverity): void;
  remove(agentId: AgentId): void;
  clear(): void;
}

export interface MergeBufferHost {
  readonly listAgents: () => readonly AgentSummary[];
  readonly isItemStillActive: (item: AlertTriggeredItem) => boolean;
  readonly onItemsFlushed: (items: readonly AlertTriggeredItem[]) => void;
  readonly isPushSuppressed: (nowMs: number) => boolean;
  readonly emitSseAlert: (event: AlertTriggeredDraft) => void;
  readonly sendWebPush: (event: AlertTriggeredDraft) => void;
}

export function toAlertSeverity(status: AgentStatus): AlertSeverity | null {
  return status === "waiting" || status === "error" || status === "new_reply"
    ? status
    : null;
}

function pickMergedSeverity(items: readonly AlertTriggeredItem[]): {
  readonly severity: AlertSeverity;
  readonly waitingKind: WaitingKind | null;
} {
  let highest: AlertSeverity = "new_reply";
  let waitingKind: WaitingKind | null = null;
  for (const item of items) {
    const itemSeverity = toAlertSeverity(item.status);
    if (itemSeverity === null) continue;
    if (SEVERITY_RANK[itemSeverity] > SEVERITY_RANK[highest]) {
      highest = itemSeverity;
      waitingKind = itemSeverity === "waiting" ? item.waitingKind : null;
    } else if (
      itemSeverity === "waiting" &&
      highest === "waiting" &&
      waitingKind === null
    ) {
      waitingKind = item.waitingKind;
    }
  }
  return { severity: highest, waitingKind };
}

function buildAlertDraft(
  items: AlertTriggeredItem[],
  agents: readonly AgentSummary[],
): AlertTriggeredDraft {
  const single = items.length === 1 ? items[0] : undefined;
  const meta =
    single !== undefined
      ? {
          severity: toAlertSeverity(single.status) ?? "new_reply",
          waitingKind: single.waitingKind,
        }
      : pickMergedSeverity(items);
  return {
    kind: "alert_triggered",
    tag: single !== undefined ? `agent:${single.agentId}` : "merged",
    severity: meta.severity,
    waitingKind: meta.waitingKind,
    merged: items.length > 1,
    agentCount: items.length,
    items,
    unreadCounts: computeAlertUnreadCounts(agents),
  };
}

/**
 * Buffers stabilized alerts across AIs for `mergeWindowMs`, keeping only the
 * latest highest-severity entry per agent before emitting one SSE/push event.
 */
export function createAlertMergeBuffer(
  mergeWindowMs: number,
  host: MergeBufferHost,
): MergeBuffer {
  const pending = new Map<AgentId, AlertTriggeredItem>();
  let mergeTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelTimer(): void {
    if (mergeTimer !== null) {
      clearTimeout(mergeTimer);
      mergeTimer = null;
    }
  }

  function flush(): void {
    mergeTimer = null;
    if (pending.size === 0) return;
    const items = [...pending.values()].filter((item) => host.isItemStillActive(item));
    pending.clear();
    if (items.length === 0) return;
    host.onItemsFlushed(items);
    const event = buildAlertDraft(items, host.listAgents());
    host.emitSseAlert(event);
    if (!host.isPushSuppressed(Date.now())) {
      host.sendWebPush(event);
    }
  }

  return {
    enqueue(item, severity): void {
      const existing = pending.get(item.agentId);
      const prevSeverity =
        existing !== undefined ? toAlertSeverity(existing.status) : null;
      if (
        prevSeverity === null ||
        SEVERITY_RANK[severity] >= SEVERITY_RANK[prevSeverity]
      ) {
        pending.set(item.agentId, item);
      }
      if (mergeTimer === null) {
        mergeTimer = setTimeout(flush, mergeWindowMs);
      }
    },
    remove(agentId): void {
      pending.delete(agentId);
      if (pending.size === 0) cancelTimer();
    },
    clear(): void {
      cancelTimer();
      pending.clear();
    },
  };
}
