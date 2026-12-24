import type { ContractInputs, ContractOutputs } from "@orca-board/contract";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { getWorkJournal, type JournalEntry } from "../adapters/sqlite/sqlite-work-journal.ts";
import { countUnrecorded } from "./work-journal-pending.ts";
import { computeIssueProgress, findWorkingGroupId } from "./work-journal-progress.ts";

// The journal is history, not state: nothing that decides what happens next may read it, and
// `check:deps` rejects such imports of this file. These functions do not check who is asking.

export type JournalInputs = ContractInputs["journal"];
export type JournalOutputs = ContractOutputs["journal"];
type OpenJournalIssue = JournalOutputs["listOpen"]["issues"][number];

type Progress = JournalOutputs["listByIssue"]["progress"];

/** Adds the disbanding of the groups involved: it is recorded once per group, without an issue. */
function withDisbands(store: StoragePort, entries: readonly JournalEntry[]): readonly JournalEntry[] {
  const groupIds = [...new Set(entries.map((entry) => entry.groupId))];
  return [...entries, ...getWorkJournal(store).list({ kinds: ["group_disbanded"], groupIds })];
}

/**
 * A group is told how far an issue has got by the records of every group, but not which terminals the
 * other groups use.
 */
function hideOtherTerminals(progress: Progress, entries: readonly JournalEntry[], groupId: string | undefined): Progress {
  if (groupId === undefined) return progress;
  const owners = new Map(entries.flatMap((entry) =>
    (entry.kind === "role_started" || entry.kind === "handed_over") && entry.terminalId !== null
      ? [[entry.terminalId, entry.groupId] as const]
      : []));
  return {
    ...progress,
    steps: progress.steps.map((step) =>
      step.terminalId === null || owners.get(step.terminalId) === groupId ? step : { ...step, terminalId: null }),
  };
}

/** A group sees its own entries, and the progress of an issue only if it has one of them. */
export function listByIssue(store: StoragePort, filter: JournalInputs["listByIssue"]): JournalOutputs["listByIssue"] {
  const { projectId, issue, groupId, kinds } = filter;
  const all = getWorkJournal(store).list({ projectId, issue });
  const own = groupId === undefined ? all : all.filter((entry) => entry.groupId === groupId);
  const counted = own.length === 0 ? [] : all;
  return {
    entries: own.filter((entry) => kinds === undefined || kinds.includes(entry.kind)),
    progress: hideOtherTerminals(computeIssueProgress(withDisbands(store, counted)), counted, groupId),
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

function toOpenIssue(store: StoragePort, entries: readonly JournalEntry[], groupId: string | undefined): readonly OpenJournalIssue[] {
  const latest = entries.at(-1);
  if (latest === undefined || latest.issue === null) return [];
  const counted = withDisbands(store, entries);
  const progress = computeIssueProgress(counted);
  // No step at all means that only notes or the like were recorded: the issue was never started.
  if (progress.done || progress.steps.length === 0) return [];
  const repo = entries.findLast((entry) => entry.repo !== null)?.repo ?? null;
  return [{
    projectId: latest.projectId, repo, issue: latest.issue,
    groupId: groupId ?? findWorkingGroupId(counted) ?? latest.groupId,
    progress: hideOtherTerminals(progress, entries, groupId),
  }];
}

export function listOpen(store: StoragePort, filter: JournalInputs["listOpen"]): JournalOutputs["listOpen"] {
  return {
    issues: getWorkJournal(store).listPossiblyOpen(filter).flatMap((entries) => toOpenIssue(store, entries, filter.groupId)),
    unrecordedCount: countUnrecorded(store),
  };
}
