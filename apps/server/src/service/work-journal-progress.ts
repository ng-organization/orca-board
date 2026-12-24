import type { ContractOutputs } from "@orca-board/contract";
import { journalValues, type JournalEntry } from "../adapters/sqlite/sqlite-work-journal.ts";

export type JournalProgress = ContractOutputs["journal"]["listByIssue"]["progress"];
type JournalProgressStep = JournalProgress["steps"][number];
type JournalStage = JournalProgressStep["stage"];
type JournalPrecision = JournalEntry["precision"];
type JournalVerdictKind = Parameters<ReturnType<typeof journalValues>["journalVerdictStep"]>[0];

/** A review or judge role. It counts for the round it was started in, whenever its verdict arrives. */
interface Check {
  readonly step: "review" | "judge";
  readonly terminalId: string | null;
  readonly round: number;
  readonly since: string | null;
  readonly precision: JournalPrecision;
  endedAt: string | null;
  ended: boolean;
}

/** Stages in which nobody is waited for but the merge itself. */
const MERGE_STAGES: ReadonlySet<JournalStage> = new Set(["merging", "ejected", "pr_closed"]);

const sortTime = (entry: JournalEntry): number => Date.parse(entry.occurredAt ?? entry.recordedAt);

/** By when it happened; at the same moment by when it was recorded, then as given. */
function inOrder(entries: readonly JournalEntry[]): readonly JournalEntry[] {
  return entries.toSorted((left, right) => {
    const byTime = sortTime(left) - sortTime(right);
    return byTime === 0 ? Date.parse(left.recordedAt) - Date.parse(right.recordedAt) : byTime;
  });
}

/** What shows that a group worked on an issue. */
const WORK_KINDS: ReadonlySet<JournalEntry["kind"]> = new Set(["group_started", "role_started", "handed_over", "merge_requested"]);
/** What a disbanded group does when it is in fact still there. */
const REJOIN_KINDS: ReadonlySet<JournalEntry["kind"]> = new Set(["group_started", "role_started", "handed_over"]);

/** Which groups have to do with one issue, and which of them stand disbanded at this point. */
class Groups {
  private readonly recorded = new Set<string>();
  private readonly disbanded = new Set<string>();
  private readonly worked = new Set<string>();

  note({ kind, groupId }: JournalEntry): void {
    if (kind === "group_disbanded") {
      this.disbanded.add(groupId);
      return;
    }
    this.recorded.add(groupId);
    if (WORK_KINDS.has(kind)) this.worked.add(groupId);
    if (REJOIN_KINDS.has(kind)) this.disbanded.delete(groupId);
  }

  /** After a merge or the lead's "done", who had worked on the issue no longer matters. */
  forgetWork(): void {
    this.worked.clear();
  }

  isDisbanded(groupId: string): boolean {
    return this.disbanded.has(groupId);
  }

  /**
   * Whether disbanding this group ends the issue: every group that worked on it stands disbanded. When
   * none did, every group with a record of it has to.
   */
  endsWith(groupId: string): boolean {
    if (this.worked.size > 0 && !this.worked.has(groupId)) return false;
    return [...(this.worked.size > 0 ? this.worked : this.recorded)].every((other) => this.disbanded.has(other));
  }
}

/**
 * Follows one issue entry by entry. A round starts whenever the code is written again: a rejection, a
 * newly started worker, or work resumed after the issue was done.
 */
class StageTracker {
  done = false;
  private round = 0;
  /** Where the issue is while no check is open. */
  private step: JournalProgressStep | null = null;
  private open: Check[] = [];
  private readonly checks: Check[] = [];
  private judgePassed = false;
  private workerId: string | null = null;
  private everDone = false;
  /** Done only because the groups were disbanded, not merged or reported done. */
  private doneByDisband = false;
  private readonly groups = new Groups();
  private readonly rejectedCommits = new Set<string>();
  private readonly mergedPrs = new Set<number>();

  steps(): JournalProgressStep[] {
    if (this.done) return [];
    if (this.open.length === 0) return this.step === null ? [] : [this.step];
    return this.open.map((check) => ({
      stage: check.step === "review" ? "reviewing" : "judging",
      since: check.since,
      precision: check.precision,
      terminalId: check.terminalId,
      endedAt: check.endedAt,
    }));
  }

  apply(entry: JournalEntry): void {
    this.groups.note(entry);
    if (journalValues().isJournalVerdictKind(entry.kind)) {
      this.applyVerdict(entry, entry.kind);
      return;
    }
    switch (entry.kind) {
      case "group_started":
      case "issue_switched":
        if (entry.kind === "group_started" && this.done && this.doneByDisband) this.reopen();
        if (this.step === null && this.open.length === 0 && !this.everDone) this.enter("breakdown", entry);
        return;
      case "role_started": this.applyRoleStarted(entry); return;
      case "role_ended": this.applyRoleEnded(entry); return;
      case "handed_over": this.applyHandedOver(entry); return;
      case "merge_requested":
      case "merge_ejected":
      case "merge_timed_out":
      case "pr_closed":
        this.applyMergeStep(entry, entry.kind);
        return;
      case "merged":
        if (entry.prNumber !== null) this.mergedPrs.add(entry.prNumber);
        this.finishDelivered();
        return;
      case "group_disbanded": this.applyDisbanded(entry); return;
      case "reported":
        if (entry.reportKind === "done" && entry.isLead === true) this.finishDelivered();
        return;
      case "lead_relaunched":
      case "report_label_only":
      case "rework_reason":
      case "mistake":
        return;
    }
  }

  private applyDisbanded(entry: JournalEntry): void {
    if (!this.groups.endsWith(entry.groupId)) return;
    const finishedBefore = this.done && !this.doneByDisband;
    this.finish();
    this.doneByDisband = !finishedBefore;
  }

  /** Merged, or reported done by the lead. */
  private finishDelivered(): void {
    this.finish();
    this.groups.forgetWork();
  }

  private reopen(): void {
    this.done = false;
    this.everDone = false;
  }

  private finish(): void {
    this.done = true;
    this.doneByDisband = false;
    this.everDone = true;
    this.step = null;
    this.startRound();
  }

  private startRound(): void {
    this.round += 1;
    this.open = [];
    this.judgePassed = false;
  }

  /** Staying in the same stage keeps the moment it was entered. */
  private enter(stage: JournalStage, entry: JournalEntry, terminalId: string | null = null): void {
    const { since, precision } = this.step?.stage === stage
      ? this.step
      : { since: entry.occurredAt, precision: entry.precision };
    this.step = { stage, since, precision, terminalId, endedAt: null };
  }

  private applyRoleStarted(entry: JournalEntry): void {
    if (entry.step === null) return;
    this.done = false;
    if (entry.step === "implement") {
      this.workerId = entry.terminalId;
      this.startRound();
      this.enter("coding", entry, entry.terminalId);
      return;
    }
    if (entry.step === "write_tests") {
      if (this.open.length === 0) this.enter("write_tests", entry, entry.terminalId);
      return;
    }
    const { step } = entry;
    const check: Check = {
      step, terminalId: entry.terminalId, round: this.round,
      since: entry.occurredAt, precision: entry.precision, endedAt: null, ended: false,
    };
    this.checks.push(check);
    this.open = [...this.open.filter((other) => !(other.ended && other.step === step)), check];
    this.step = null;
  }

  private applyRoleEnded(entry: JournalEntry): void {
    if (entry.terminalId === null) return;
    const check = this.open.find((candidate) => candidate.terminalId === entry.terminalId);
    if (check !== undefined) {
      check.ended = true;
      check.endedAt = entry.occurredAt;
    } else if (this.step?.terminalId === entry.terminalId) {
      this.step = { ...this.step, endedAt: entry.occurredAt };
    }
  }

  private applyHandedOver(entry: JournalEntry): void {
    this.done = false;
    this.workerId = entry.terminalId ?? this.workerId;
    if (this.open.length === 0) this.enter("awaiting_review", entry);
  }

  private applyMergeStep(entry: JournalEntry, kind: "merge_requested" | "merge_ejected" | "merge_timed_out" | "pr_closed"): void {
    const alreadyMerged = entry.prNumber !== null && this.mergedPrs.has(entry.prNumber);
    if (kind === "merge_requested" && alreadyMerged) return;
    if (kind === "merge_timed_out" && this.done) return;
    // With every group gone nobody is left to act on a closed pull request, so it would stay open for ever.
    if (kind === "pr_closed" && this.done && this.doneByDisband) return;
    this.done = false;
    this.open = [];
    this.enter(kind === "merge_ejected" ? "ejected" : kind === "pr_closed" ? "pr_closed" : "merging", entry);
  }

  private applyVerdict(entry: JournalEntry, kind: JournalVerdictKind): void {
    const step = journalValues().journalVerdictStep(kind);
    const rejected = kind === "review_rejected" || kind === "judge_rejected";
    const commit = entry.commit === journalValues().JOURNAL_NO_COMMIT ? null : entry.commit;
    if (rejected && commit !== null) this.rejectedCommits.add(`${step} ${commit}`);
    if (this.done) return;
    const check = entry.terminalId === null
      ? undefined
      : this.checks.findLast((candidate) => candidate.terminalId === entry.terminalId && candidate.step === step);
    if (check !== undefined && check.round !== this.round) return;
    // A pass that no started role accounts for does not undo a rejection of the same commit.
    if (!rejected && check === undefined && commit !== null && this.rejectedCommits.has(`${step} ${commit}`)) return;

    if (rejected) {
      this.startRound();
      this.enter("coding", entry, this.workerId);
      return;
    }
    this.applyPass(entry, kind, check);
  }

  private applyPass(entry: JournalEntry, kind: JournalVerdictKind, check: Check | undefined): void {
    if (kind === "judge_passed") this.judgePassed = true;
    this.open = this.open.filter((candidate) => candidate !== check);
    const mergeStarted = this.step !== null && MERGE_STAGES.has(this.step.stage);
    if (this.open.length === 0 && !mergeStarted) {
      this.enter(this.judgePassed ? "awaiting_merge" : "awaiting_judge", entry);
    }
  }
}

/** Several rejections of the same commit in the same step are one round; without a commit each counts. */
function countRejections(entries: readonly JournalEntry[], kind: "review_rejected" | "judge_rejected"): number {
  return new Set(entries
    .filter((entry) => entry.kind === kind)
    .map((entry) => (entry.commit === null || entry.commit === journalValues().JOURNAL_NO_COMMIT ? `id:${entry.id}` : entry.commit))).size;
}

function hasCheckWithoutVerdict(entries: readonly JournalEntry[]): boolean {
  const gaveVerdict = new Set(entries.flatMap((entry) =>
    journalValues().isJournalVerdictKind(entry.kind) ? [`${journalValues().journalVerdictStep(entry.kind)} ${String(entry.terminalId)}`] : []));
  return entries.some((entry) => entry.kind === "role_ended"
    && (entry.step === "review" || entry.step === "judge")
    && !gaveVerdict.has(`${entry.step} ${String(entry.terminalId)}`));
}

function findStartedAt(ordered: readonly JournalEntry[]): string | null {
  return ordered.find((entry) => entry.kind === "group_started" || entry.kind === "issue_switched"
    || (entry.kind === "role_started" && entry.step !== null))?.occurredAt ?? null;
}

/**
 * The group to name for an issue: the one that worked on it last and is still there, else the one that
 * worked on it last, else the one that recorded last. `entries` as for `computeIssueProgress`.
 */
export function findWorkingGroupId(entries: readonly JournalEntry[]): string | undefined {
  const ordered = inOrder(entries);
  const groups = new Groups();
  for (const entry of ordered) groups.note(entry);
  const work = ordered.filter((entry) => WORK_KINDS.has(entry.kind));
  return (work.findLast((entry) => !groups.isDisbanded(entry.groupId))
    ?? work.at(-1)
    ?? ordered.findLast((entry) => entry.kind !== "group_disbanded"))?.groupId;
}

/**
 * Works out which stage an issue is at, since when, and whether it is done.
 *
 * `entries` are all entries of one issue, of every group and in any order, plus the `group_disbanded`
 * entries of those groups. Nothing here is stored, so these rules can change without touching what
 * was recorded.
 */
export function computeIssueProgress(entries: readonly JournalEntry[]): JournalProgress {
  const ordered = inOrder(entries);
  const tracker = new StageTracker();
  for (const entry of ordered) tracker.apply(entry);
  const [firstMerge, ...laterMerges] = ordered.filter((entry) => entry.kind === "merged");
  return {
    done: tracker.done,
    startedAt: findStartedAt(ordered),
    mergedAt: firstMerge?.occurredAt ?? null,
    rejections: { review: countRejections(entries, "review_rejected"), judge: countRejections(entries, "judge_rejected") },
    atLeast: hasCheckWithoutVerdict(entries),
    fixesAfterMerge: laterMerges.flatMap(({ prNumber, occurredAt }) =>
      prNumber === null || occurredAt === null ? [] : [{ prNumber, mergedAt: occurredAt }]),
    steps: tracker.steps(),
  };
}
