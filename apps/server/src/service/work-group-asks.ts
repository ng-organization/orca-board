import { DEFAULT_LEAD_ROLE_ID, type WorkGroupInboxEntry, type WorkGroupRosterDoc } from "@orca-board/contract";
import { sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

const NO_MACHINES: MachineLookupContext = { byCode: new Map(), byName: new Map() };

/** What a person is shown about one `decide` entry. `unrecorded`: the work moved on and nobody noted the answer. */
export type AskState = "waiting" | "answered" | "superseded" | "unrecorded";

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

/** Goes at the end of a message about a report, so that whoever reads it can answer by this id. */
export function tagEntryToAnswer(entry: Pick<WorkGroupInboxEntry, "id" | "kind">): string {
  return entry.kind === "decide" ? ` [entry ${entry.id}]` : "";
}

export function isReportedByLead(entry: WorkGroupInboxEntry): boolean {
  return entry.ask?.fromLead ?? entry.role === DEFAULT_LEAD_ROLE_ID;
}

/**
 * What the lead asked and nobody noted an answer to, `unrecorded` included: the inbox goes away with the group, and then
 * nobody would see it again. Members report to the lead, so what they asked may go with it. Entries from before answers
 * could be recorded do not count; noting something on each of them would tell nobody anything.
 * A lead may have another role name, and an entry known only from its label does not say who led: the roster does.
 */
export function findAsksBlockingDisband(
  entries: readonly WorkGroupInboxEntry[], roster: WorkGroupRosterDoc, machineCtx: MachineLookupContext = NO_MACHINES,
): readonly WorkGroupInboxEntry[] {
  return entries.filter((entry) => {
    const state = describeAsk(entry, roster);
    const byLead = isReportedByLead(entry) || (entry.ask === undefined && sameTerminalRef(entry.from, roster.leadTerminalId, machineCtx));
    return byLead && (state === "waiting" || state === "unrecorded") && !isOlderThanAnswers(entry);
  });
}
