import { contractParts, type ContractOutputs } from "@orca-board/contract";
import type { JournalEntry } from "../adapters/sqlite/sqlite-work-journal.ts";

const { JOURNAL_NO_COMMIT, isJournalVerdictKind, journalVerdictStep } = contractParts["work-groups/journal"].values;

export type JournalProgress = ContractOutputs["journal"]["listByIssue"]["progress"];
type JournalProgressStep = JournalProgress["steps"][number];
type JournalStage = JournalProgressStep["stage"];
type JournalPrecision = JournalEntry["precision"];
type JournalVerdictKind = Parameters<typeof journalVerdictStep>[0];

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

/** Kinds that only leave a trace: they do not say which group is working on the issue. */
const TRACE_KINDS: ReadonlySet<JournalEntry["kind"]> = new Set([
  "role_ended", "lead_relaunched", "report_label_only", "rework_reason", "mistake", "group_disbanded",
]);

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
  /** Done only because the group was disbanded: a new group starting on the issue takes it up again. */
  private doneByDisband = false;
  /** The group that did the latest work: disbanding any other group does not end the issue. */
  private workingGroupId: string | null = null;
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
    if (!TRACE_KINDS.has(entry.kind)) this.workingGroupId = entry.groupId;
    if (isJournalVerdictKind(entry.kind)) {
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
        this.finish();
        return;
      case "group_disbanded": this.applyDisbanded(entry); return;
      case "reported":
        if (entry.reportKind === "done" && entry.isLead === true) this.finish();
        return;
      case "lead_relaunched":
      case "report_label_only":
      case "rework_reason":
      case "mistake":
        return;
    }
  }

  private applyDisbanded(entry: JournalEntry): void {
    if (this.workingGroupId !== null && this.workingGroupId !== entry.groupId) return;
    const finishedBefore = this.done && !this.doneByDisband;
    this.finish();
    this.doneByDisband = !finishedBefore;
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
    this.done = false;
    this.open = [];
    this.enter(kind === "merge_ejected" ? "ejected" : kind === "pr_closed" ? "pr_closed" : "merging", entry);
  }

  private applyVerdict(entry: JournalEntry, kind: JournalVerdictKind): void {
    const step = journalVerdictStep(kind);
    const rejected = kind === "review_rejected" || kind === "judge_rejected";
    const commit = entry.commit === JOURNAL_NO_COMMIT ? null : entry.commit;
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
    .map((entry) => (entry.commit === null || entry.commit === JOURNAL_NO_COMMIT ? `id:${entry.id}` : entry.commit))).size;
}

function hasCheckWithoutVerdict(entries: readonly JournalEntry[]): boolean {
  const gaveVerdict = new Set(entries.flatMap((entry) =>
    isJournalVerdictKind(entry.kind) ? [`${journalVerdictStep(entry.kind)} ${String(entry.terminalId)}`] : []));
  return entries.some((entry) => entry.kind === "role_ended"
    && (entry.step === "review" || entry.step === "judge")
    && !gaveVerdict.has(`${entry.step} ${String(entry.terminalId)}`));
}

function findStartedAt(ordered: readonly JournalEntry[]): string | null {
  return ordered.find((entry) => entry.kind === "group_started" || entry.kind === "issue_switched"
    || (entry.kind === "role_started" && entry.step !== null))?.occurredAt ?? null;
}

/**
 * Works out which stage an issue is at, since when, and whether it is done.
 *
 * `entries` are all entries of one issue in any order, plus the `group_disbanded` entries of the
 * groups that worked on it. Nothing here is stored, so these rules can change without touching what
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
