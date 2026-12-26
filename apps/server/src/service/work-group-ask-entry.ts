import type { DecideReportPayload, WorkGroupInboxEntry } from "@orca-board/contract";
import { isAwaitingAnswer } from "./work-group-asks.ts";

type InboxAsk = NonNullable<WorkGroupInboxEntry["ask"]>;

/** What the backend knows about a report besides its text. */
export type AskOrigin = Pick<InboxAsk, "fromLead" | "issueNumber" | "projectId">;

export type PlacedReport =
  | { readonly ok: true; readonly changed: true; readonly entry: WorkGroupInboxEntry; readonly entries: readonly WorkGroupInboxEntry[] }
  /** The same report was there already; it stays as it is. */
  | { readonly ok: true; readonly changed: false; readonly entry: WorkGroupInboxEntry }
  | { readonly ok: false; readonly changed: false; readonly message: string };

/** The first version of a question. Options whose effects were not stated are kept as `null`: not said, not harmless. */
export function buildInboxAsk(report: DecideReportPayload, origin: AskOrigin, nowIso: string): InboxAsk {
  const { question, options, recommendation, reason, ifUndecided, needs, steps, device, optionEffects } = report;
  return {
    question, options: [...options], recommendation, reason,
    ...(needs !== undefined ? { needs } : {}),
    ...(ifUndecided !== undefined ? { ifUndecided } : {}),
    ...(steps !== undefined ? { steps: [...steps] } : {}),
    ...(device !== undefined ? { device } : {}),
    optionEffects: optionEffects ?? options.map(() => null),
    version: 1, since: nowIso, ...origin,
  };
}

/** The issue number in an `orca.ticket` label, or `null` when there is none to read. */
export function parseTicketLabel(ticket: string | undefined): number | null {
  if (ticket === undefined || !/^[1-9][0-9]*$/u.test(ticket)) return null;
  const issueNumber = Number(ticket);
  return Number.isSafeInteger(issueNumber) ? issueNumber : null;
}

/** The full report takes the place of what was known from the label; an answer or progress given in the meantime stays. */
function fillPlaceholder(placeholder: WorkGroupInboxEntry, report: WorkGroupInboxEntry): WorkGroupInboxEntry {
  const { answer, supersededBy, pending, unsent, check } = placeholder;
  return {
    ...report,
    recoveredFromLabel: false,
    ...(report.ask !== undefined ? { ask: { ...report.ask, since: placeholder.time } } : {}),
    ...(answer !== undefined ? { answer } : {}),
    ...(supersededBy !== undefined ? { supersededBy } : {}),
    ...(pending !== undefined ? { pending } : {}),
    ...(unsent !== undefined ? { unsent } : {}),
    ...(check !== undefined ? { check } : {}),
  };
}

function whyNotReplaceable(previous: WorkGroupInboxEntry | undefined, replaces: string, isOwn: (entry: WorkGroupInboxEntry) => boolean): string | null {
  if (previous === undefined) return `Entry "${replaces}" to replace is not in this inbox.`;
  if (previous.kind !== "decide") return `Entry "${replaces}" to replace is a ${previous.kind} report, not a decide report.`;
  if (!isOwn(previous)) return `Entry "${replaces}" to replace was reported by someone else.`;
  if (previous.supersededBy !== undefined) return `Entry "${replaces}" was already replaced by "${previous.supersededBy}".`;
  return isAwaitingAnswer(previous) ? null : `Entry "${replaces}" to replace was already answered; report a new question instead.`;
}

/**
 * Puts a report into the inbox, over the placeholder when its label was seen first. With `replaces` the previous
 * version is marked in the same step, so there is never a moment with two open versions or none.
 */
export function placeReport(params: {
  readonly entries: readonly WorkGroupInboxEntry[];
  readonly report: WorkGroupInboxEntry;
  /** What the inbox already holds for this very report. */
  readonly existing: WorkGroupInboxEntry | undefined;
  readonly replaces?: string | undefined;
  /** Whether the reporter may replace this entry: they reported it, or they took over from the lead who did. */
  readonly isOwn: (entry: WorkGroupInboxEntry) => boolean;
}): PlacedReport {
  const { entries, report, existing, replaces, isOwn } = params;
  if (existing !== undefined && (existing.recoveredFromLabel !== true || report.recoveredFromLabel === true)) {
    return { ok: true, changed: false, entry: existing };
  }
  let entry = existing === undefined ? report : fillPlaceholder(existing, report);
  let previous: WorkGroupInboxEntry | undefined;
  if (replaces !== undefined && entry.ask !== undefined) {
    previous = entries.find((item) => item.id === replaces && item !== existing);
    const refusal = whyNotReplaceable(previous, replaces, isOwn);
    if (previous === undefined || refusal !== null) return { ok: false, changed: false, message: refusal ?? "" };
    entry = { ...entry, ask: { ...entry.ask, version: (previous.ask?.version ?? 1) + 1, since: previous.ask?.since ?? previous.time } };
  }
  const placed = entries.map((item) => {
    if (item === existing) return entry;
    return item === previous ? { ...item, supersededBy: entry.id } : item;
  });
  return { ok: true, changed: true, entry, entries: existing === undefined ? [...placed, entry] : placed };
}
