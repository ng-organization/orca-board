import type {
  AgentActivityEvent,
  AgentAnomaly,
  AgentSummary,
  AgentWaitingOn,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import {
  formatStatusDuration,
  MS_PER_MINUTE,
} from "../../shared/store/duration.ts";

export const DEFAULT_STALL_MINUTES = 20;

function isSameWaitingOn(
  a: AgentWaitingOn | null | undefined,
  b: AgentWaitingOn | null | undefined,
): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return false;
  }
  if (a.kind !== b.kind || a.since !== b.since) return false;
  if (a.kind === "merge_queue" && b.kind === "merge_queue") {
    return a.prNumber === b.prNumber && a.position === b.position;
  }
  if (a.kind === "children" && b.kind === "children") {
    if (a.count !== b.count || a.names.length !== b.names.length) return false;
    return a.names.every((name, idx) => name === b.names[idx]);
  }
  return true;
}

function isSameAnomaly(
  a: AgentAnomaly | null | undefined,
  b: AgentAnomaly | null | undefined,
): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return false;
  }
  return a.kind === b.kind && a.since === b.since;
}

export function resolveEffectiveAnomaly(
  agent: AgentSummary,
  referenceNowMs: number | undefined,
  stallMinutes: number = DEFAULT_STALL_MINUTES,
): AgentAnomaly | null {
  if (agent.anomaly !== undefined && agent.anomaly !== null) {
    return agent.anomaly;
  }
  if (
    referenceNowMs === undefined ||
    !Number.isFinite(referenceNowMs) ||
    referenceNowMs <= 0
  ) {
    return null;
  }
  if (
    agent.waitingOn?.kind === "merge_queue" ||
    agent.waitingOn?.kind === "children"
  ) {
    return null;
  }
  if (agent.status !== "working") return null;
  if (agent.lastActivityAt === undefined) return null;
  const lastIso = agent.lastActivityAt;
  const lastMs = Date.parse(lastIso);
  if (!Number.isFinite(lastMs)) return null;
  const thresholdMs =
    (stallMinutes > 0 ? stallMinutes : DEFAULT_STALL_MINUTES) * MS_PER_MINUTE;
  if (referenceNowMs - lastMs >= thresholdMs) {
    return { kind: "stalled", since: lastIso };
  }
  return null;
}

export type AnomalyTone = "waiting" | "muted" | "danger";

export function resolveAnomalyTone(anomaly: AgentAnomaly): AnomalyTone {
  switch (anomaly.kind) {
    case "approval_stuck":
      return "waiting";
    case "stalled":
    case "done_idle":
      return "muted";
    case "quota_exhausted":
      return "danger";
  }
}

export function resolveAnomalyBadgeColorClass(anomaly: AgentAnomaly): string {
  switch (resolveAnomalyTone(anomaly)) {
    case "danger":
      return "bg-status-error-bg text-danger-fg";
    case "waiting":
      return "bg-warning-badge-bg text-status-waiting-fg";
    case "muted":
      return "bg-bg-raised text-text-muted";
  }
}

export function attentionSinceOfAgent(
  agent: AgentSummary,
  referenceNowMs?: number,
  stallMinutes: number = DEFAULT_STALL_MINUTES,
): string | null {
  const anomaly = resolveEffectiveAnomaly(agent, referenceNowMs, stallMinutes);
  if (anomaly !== null && agent.status === "waiting") {
    return anomaly.since <= agent.statusSince
      ? anomaly.since
      : agent.statusSince;
  }
  if (anomaly !== null) return anomaly.since;
  if (agent.status === "waiting") return agent.statusSince;
  return null;
}

export function compareAgentsByAttention(
  a: AgentSummary,
  b: AgentSummary,
  referenceNowMs: number | undefined,
  stallMinutes: number,
  compareTier: (a: AgentSummary, b: AgentSummary) => number,
): number {
  const aSince = attentionSinceOfAgent(a, referenceNowMs, stallMinutes);
  const bSince = attentionSinceOfAgent(b, referenceNowMs, stallMinutes);
  if ((aSince !== null) !== (bSince !== null)) return aSince !== null ? -1 : 1;
  if (aSince !== null && bSince !== null && aSince !== bSince) {
    return aSince < bSince ? -1 : 1;
  }
  const tierDiff = compareTier(a, b);
  if (tierDiff !== 0) return tierDiff;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function formatWaitingOnLabel(
  locale: Locale,
  waitingOn: AgentWaitingOn,
  referenceNowMs: number,
): LocalizedText {
  switch (waitingOn.kind) {
    case "merge_queue": {
      const duration = formatStatusDuration(
        locale,
        waitingOn.since,
        referenceNowMs,
      );
      if (waitingOn.position !== null) {
        return t(locale, "board.waiting_merge_queue_position", {
          pr: String(waitingOn.prNumber),
          position: String(waitingOn.position),
          duration,
        });
      }
      return t(locale, "board.waiting_merge_queue", {
        pr: String(waitingOn.prNumber),
        duration,
      });
    }
    case "children": {
      if (waitingOn.names.length > 0) {
        const sep = t(locale, "board.waiting_children_sep");
        return t(locale, "board.waiting_children_named", {
          count: waitingOn.count,
          names: waitingOn.names.join(sep),
        });
      }
      return t(locale, "board.waiting_children", { count: waitingOn.count });
    }
    case "owner":
      return t(locale, "board.waiting_owner");
  }
}

export function formatAnomalyLabel(
  locale: Locale,
  agent: AgentSummary,
  anomaly: AgentAnomaly,
  referenceNowMs: number,
): LocalizedText {
  switch (anomaly.kind) {
    case "stalled":
      return t(locale, "board.anomaly_stalled", {
        duration: formatStatusDuration(locale, anomaly.since, referenceNowMs),
      });
    case "done_idle":
      return t(locale, "board.anomaly_done_idle");
    case "quota_exhausted":
      return t(locale, "board.anomaly_quota_exhausted");
    case "approval_stuck":
      return agent.status === "waiting" && agent.waitingKind === "login"
        ? t(locale, "board.anomaly_login_stuck")
        : t(locale, "board.anomaly_approval_stuck");
  }
}

export function patchAgentFromActivityEvent(
  agent: AgentSummary,
  event: AgentActivityEvent,
): { readonly next: AgentSummary; readonly anomalyChanged: boolean } {
  const nextLast =
    event.lastActivityAt !== undefined
      ? event.lastActivityAt
      : agent.lastActivityAt;
  const nextWaiting =
    event.waitingOn !== undefined ? event.waitingOn : agent.waitingOn;
  const nextAnomaly =
    event.anomaly !== undefined ? event.anomaly : agent.anomaly;
  const anomalyChanged =
    event.anomaly !== undefined && !isSameAnomaly(agent.anomaly, nextAnomaly);
  if (
    agent.activity === event.activity &&
    agent.lastActivityAt === nextLast &&
    isSameWaitingOn(agent.waitingOn, nextWaiting) &&
    isSameAnomaly(agent.anomaly, nextAnomaly)
  ) {
    return { next: agent, anomalyChanged: false };
  }
  return {
    next: {
      ...agent,
      activity: event.activity,
      ...(nextLast !== undefined ? { lastActivityAt: nextLast } : {}),
      ...(nextWaiting !== undefined ? { waitingOn: nextWaiting } : {}),
      ...(nextAnomaly !== undefined ? { anomaly: nextAnomaly } : {}),
    },
    anomalyChanged,
  };
}

export function resolveRowWaitingText(
  locale: Locale,
  agent: AgentSummary,
  anomaly: AgentAnomaly | null,
  referenceNowMs: number,
): LocalizedText | null {
  const waitingOn = agent.waitingOn ?? null;
  if (waitingOn === null) return null;
  if (waitingOn.kind === "owner" && anomaly !== null) return null;
  return formatWaitingOnLabel(locale, waitingOn, referenceNowMs);
}
