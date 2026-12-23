import type { ContractInputs, ContractOutputs } from "@orca-board/contract";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { getWorkJournal, type JournalEntry } from "../adapters/sqlite/sqlite-work-journal.ts";
import { countUnrecorded } from "./work-journal-pending.ts";
import { computeIssueProgress } from "./work-journal-progress.ts";

// The journal is history, not state: nothing that decides what happens next may read it, and
// `check:deps` rejects such imports of this file. These functions do not check who is asking.

export type JournalInputs = ContractInputs["journal"];
export type JournalOutputs = ContractOutputs["journal"];
type OpenJournalIssue = JournalOutputs["listOpen"]["issues"][number];

/** Adds the disbanding of the groups involved: recorded once per group, without an issue, it ends every issue of the group. */
function computeProgress(store: StoragePort, entries: readonly JournalEntry[]): JournalOutputs["listByIssue"]["progress"] {
  const groupIds = [...new Set(entries.map((entry) => entry.groupId))];
  return computeIssueProgress([...entries, ...getWorkJournal(store).list({ kinds: ["group_disbanded"], groupIds })]);
}

export function listByIssue(store: StoragePort, filter: JournalInputs["listByIssue"]): JournalOutputs["listByIssue"] {
  const { projectId, issue, groupId, kinds } = filter;
  const entries = getWorkJournal(store).list({ projectId, issue, groupIds: groupId === undefined ? undefined : [groupId] });
  return {
    entries: entries.filter((entry) => kinds === undefined || kinds.includes(entry.kind)),
    progress: computeProgress(store, entries),
    unrecordedCount: countUnrecorded(store),
  };
}

export function listByTime(store: StoragePort, filter: JournalInputs["listByTime"]): JournalOutputs["listByTime"] {
  const { from, to, projectId, groupId, kinds } = filter;
  const occurred = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  const groupIds = groupId === undefined ? undefined : [groupId];
  return {
    entries: [...getWorkJournal(store).list({ projectId, groupIds, kinds, occurred })],
    unrecordedCount: countUnrecorded(store),
  };
}

function toOpenIssue(store: StoragePort, entries: readonly JournalEntry[]): readonly OpenJournalIssue[] {
  const latest = entries.at(-1);
  if (latest === undefined || latest.issue === null) return [];
  const progress = computeProgress(store, entries);
  // No step at all means that only notes or the like were recorded: the issue was never started.
  if (progress.done || progress.steps.length === 0) return [];
  const repo = entries.findLast((entry) => entry.repo !== null)?.repo ?? null;
  return [{ projectId: latest.projectId, repo, issue: latest.issue, groupId: latest.groupId, progress }];
}

export function listOpen(store: StoragePort, filter: JournalInputs["listOpen"]): JournalOutputs["listOpen"] {
  return {
    issues: getWorkJournal(store).listPossiblyOpen(filter).flatMap((entries) => toOpenIssue(store, entries)),
    unrecordedCount: countUnrecorded(store),
  };
}
