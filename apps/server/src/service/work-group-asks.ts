import { DEFAULT_LEAD_ROLE_ID, type WorkGroupInboxEntry, type WorkGroupRosterDoc } from "@orca-board/contract";

/** What a person is shown about one `decide` entry. `unrecorded`: the work moved on and nobody noted the answer. */
type AskState = "waiting" | "answered" | "superseded" | "unrecorded";

/**
 * Nobody has answered this `decide` entry yet. Reminders and pruning use it, so it also holds for `unrecorded` ones:
 * they must stay in the inbox. Whether an entry was read says nothing about whether it was answered.
 */
export function isAwaitingAnswer(entry: WorkGroupInboxEntry): boolean {
  return entry.kind === "decide" && entry.answer === undefined && entry.supersededBy === undefined;
}

/** Left over from before answers could be recorded at all. */
function isOlderThanAnswers(entry: WorkGroupInboxEntry): boolean {
  return entry.ask === undefined && entry.recoveredFromLabel !== true;
}

/**
 * `null` for entries that are not `decide`. The order of the checks is part of the definition.
 * @public The overview page (#1206) shows it.
 */
export function describeAsk(entry: WorkGroupInboxEntry, roster: WorkGroupRosterDoc | null): AskState | null {
  if (entry.kind !== "decide") return null;
  if (entry.supersededBy !== undefined) return "superseded";
  if (entry.answer !== undefined) return "answered";
  const issueNumber = entry.ask?.issueNumber ?? null;
  if (issueNumber !== null && roster?.completedIssues.includes(issueNumber) === true) return "unrecorded";
  if (isOlderThanAnswers(entry)) return "unrecorded";
  return "waiting";
}

export function isReportedByLead(entry: WorkGroupInboxEntry): boolean {
  return entry.ask?.fromLead ?? entry.role === DEFAULT_LEAD_ROLE_ID;
}

/**
 * What the lead asked and nobody noted an answer to, `unrecorded` included: the inbox goes away with the group, and then
 * nobody would see it again. Members report to the lead, so what they asked may go with it. Entries from before answers
 * could be recorded do not count; noting something on each of them would tell nobody anything.
 */
export function findAsksBlockingDisband(entries: readonly WorkGroupInboxEntry[], roster: WorkGroupRosterDoc): readonly WorkGroupInboxEntry[] {
  return entries.filter((entry) => {
    const state = describeAsk(entry, roster);
    return isReportedByLead(entry) && (state === "waiting" || state === "unrecorded") && !isOlderThanAnswers(entry);
  });
}
