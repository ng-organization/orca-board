import type {
  AgentSummary,
  AlertSeverity,
  AlertTriggeredEvent,
  AlertTriggeredItem,
  AlertUnreadCounts,
  WaitingKind,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";

export type AlertTriggeredDraft = Omit<AlertTriggeredEvent, "seq" | "serverTime">;

export type PrivateTextField = "projectName" | "agentName";

export type PrivateTextFilter = (
  text: string,
  field: PrivateTextField,
) => string | Promise<string>;

export interface BuildAlertPushPayloadOptions {
  readonly filterPrivateText?: PrivateTextFilter;
  readonly locale?: Locale;
}

export interface AlertPushPayload {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly url: string;
  readonly unreadCounts: AlertUnreadCounts;
}

interface FilteredItemNames {
  readonly agentName: string;
  readonly projectName: string;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

/**
 * Counts unhandled alerts across AI agents (waiting, error, new_reply).
 */
export function computeAlertUnreadCounts(
  agents: readonly AgentSummary[],
): AlertUnreadCounts {
  let waiting = 0;
  let error = 0;
  let newReply = 0;
  for (const agent of agents) {
    if (agent.status === "waiting") {
      waiting += 1;
    } else if (agent.status === "error") {
      error += 1;
    } else if (agent.status === "new_reply") {
      newReply += 1;
    }
  }
  return {
    total: waiting + error + newReply,
    waiting,
    error,
    newReply,
  };
}

function formatActionLabel(
  locale: Locale,
  severity: AlertSeverity,
  waitingKind: WaitingKind | null,
): string {
  if (severity === "error") {
    return t(locale, "alerts.push.action_error");
  }
  if (severity === "new_reply") {
    return t(locale, "alerts.push.action_new_reply");
  }
  if (waitingKind === "approval") {
    return t(locale, "alerts.push.action_waiting_approval");
  }
  if (waitingKind === "answer") {
    return t(locale, "alerts.push.action_waiting_answer");
  }
  if (waitingKind === "login") {
    return t(locale, "alerts.push.action_waiting_login");
  }
  return t(locale, "alerts.push.action_waiting");
}

function buildAlertUrl(
  event: AlertTriggeredDraft,
  singleItem: AlertTriggeredItem | undefined,
): string {
  if (event.merged || singleItem === undefined) {
    return "/";
  }
  const params = new URLSearchParams({ agentId: singleItem.agentId });
  if (singleItem.status === "waiting") {
    params.set("focus", singleItem.questionId ?? singleItem.waitingKind ?? "waiting");
  }
  return `/?${params.toString()}`;
}

function formatMergedProjects(
  locale: Locale,
  names: readonly FilteredItemNames[],
): string {
  const counts = new Map<string, number>();
  for (const entry of names) {
    counts.set(entry.projectName, (counts.get(entry.projectName) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((left, right) => right[1] - left[1]);
  const separator = t(locale, "alerts.push.project_list_separator");
  return sorted
    .map(([projectName, count]) =>
      t(locale, "alerts.push.project_count", { projectName, count }),
    )
    .join(separator);
}

function assemblePayload(
  event: AlertTriggeredDraft,
  locale: Locale,
  filteredNames: readonly FilteredItemNames[],
): AlertPushPayload {
  const title = t(locale, "alerts.push.brand_title");
  const singleItem = event.items[0];
  const singleNames = filteredNames[0];
  if (!event.merged && singleItem !== undefined && singleNames !== undefined) {
    const action = formatActionLabel(locale, event.severity, event.waitingKind);
    const body = t(locale, "alerts.push.single_body", {
      agentName: singleNames.agentName,
      projectName: singleNames.projectName,
      action,
    });
    return {
      title,
      body,
      tag: event.tag,
      url: buildAlertUrl(event, singleItem),
      unreadCounts: event.unreadCounts,
    };
  }
  const action = formatActionLabel(locale, event.severity, null);
  const projects = formatMergedProjects(locale, filteredNames);
  const body = t(locale, "alerts.push.merged_body", {
    count: event.agentCount,
    action,
    projects,
  });
  return {
    title,
    body,
    tag: event.tag,
    url: buildAlertUrl(event, undefined),
    unreadCounts: event.unreadCounts,
  };
}

function resolveFilteredNames(
  items: readonly AlertTriggeredItem[],
  filter: PrivateTextFilter | undefined,
): readonly FilteredItemNames[] | Promise<readonly FilteredItemNames[]> {
  if (filter === undefined) {
    return items.map((item) => ({
      agentName: item.agentName,
      projectName: item.projectName,
    }));
  }
  const syncResults: FilteredItemNames[] = [];
  let pending: (readonly [string | Promise<string>, string | Promise<string>])[] | null =
    null;
  for (const item of items) {
    const agentOut = filter(item.agentName, "agentName");
    const projectOut = filter(item.projectName, "projectName");
    if (pending === null && !isPromiseLike(agentOut) && !isPromiseLike(projectOut)) {
      syncResults.push({ agentName: agentOut, projectName: projectOut });
      continue;
    }
    if (pending === null) {
      pending = syncResults.map((entry) => [entry.agentName, entry.projectName]);
    }
    pending.push([agentOut, projectOut]);
  }
  if (pending === null) {
    return syncResults;
  }
  return Promise.all(
    pending.map(async ([agentName, projectName]) => ({
      agentName: await agentName,
      projectName: await projectName,
    })),
  );
}

/**
 * Builds a minimal Web Push payload containing only who, which project,
 * what happened, tag, navigation URL, and unread badge counts (ADR 0016).
 */
export function buildAlertPushPayload(
  event: AlertTriggeredDraft,
  options: BuildAlertPushPayloadOptions = {},
): AlertPushPayload | Promise<AlertPushPayload> {
  const locale: Locale = options.locale ?? "zh-CN";
  const resolved = resolveFilteredNames(event.items, options.filterPrivateText);
  if (isPromiseLike(resolved)) {
    return resolved.then((names) => assemblePayload(event, locale, names));
  }
  return assemblePayload(event, locale, resolved);
}
