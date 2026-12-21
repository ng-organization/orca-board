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

type RawNameSlot = readonly [string | Promise<string>, string | Promise<string>];

function collectStartedPromises(slots: readonly RawNameSlot[]): Promise<string>[] {
  const started: Promise<string>[] = [];
  for (const [agentName, projectName] of slots) {
    if (isPromiseLike(agentName)) started.push(agentName);
    if (isPromiseLike(projectName)) started.push(projectName);
  }
  return started;
}

function toThrownError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

async function awaitFilteredNames(
  slots: readonly RawNameSlot[],
): Promise<readonly FilteredItemNames[]> {
  const flat: Promise<string>[] = [];
  for (const [agentName, projectName] of slots) {
    flat.push(
      isPromiseLike(agentName) ? agentName : Promise.resolve(agentName),
      isPromiseLike(projectName) ? projectName : Promise.resolve(projectName),
    );
  }
  const settled = await Promise.allSettled(flat);
  const results: FilteredItemNames[] = [];
  for (let i = 0; i < settled.length; i += 2) {
    const agentRes = settled[i];
    const projectRes = settled[i + 1];
    if (agentRes?.status === "rejected") {
      throw toThrownError(agentRes.reason);
    }
    if (projectRes?.status === "rejected") {
      throw toThrownError(projectRes.reason);
    }
    if (agentRes?.status !== "fulfilled" || projectRes?.status !== "fulfilled") {
      throw new Error("Unexpected alert filter settlement state");
    }
    results.push({ agentName: agentRes.value, projectName: projectRes.value });
  }
  return results;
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
  const slots: RawNameSlot[] = [];
  const syncResults: FilteredItemNames[] = [];
  let hasPromise = false;
  try {
    for (const item of items) {
      const agentOut = filter(item.agentName, "agentName");
      const projectOut = filter(item.projectName, "projectName");
      slots.push([agentOut, projectOut]);
      if (isPromiseLike(agentOut) || isPromiseLike(projectOut)) {
        hasPromise = true;
      } else if (!hasPromise) {
        syncResults.push({ agentName: agentOut, projectName: projectOut });
      }
    }
  } catch (err: unknown) {
    const started = collectStartedPromises(slots);
    if (started.length > 0) {
      return Promise.allSettled(started).then(() => {
        throw toThrownError(err);
      });
    }
    throw err;
  }
  return hasPromise ? awaitFilteredNames(slots) : syncResults;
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
