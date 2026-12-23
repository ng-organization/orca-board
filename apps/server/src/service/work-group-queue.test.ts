import {
  WORK_GROUP_COMPLETED_ISSUES_MAX,
  WORK_GROUP_ISSUE_QUEUE_MAX,
  WorkGroupRosterDocSchema,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import {
  appendCompletedIssue,
  extractUniqueIssueNumberFromSummary,
  formatLeadNameForIssue,
  formatQueueAdvanceWakeText,
  normalizeStartIssueQueue,
  validateDoneIssueForRoster,
} from "./work-group-queue.ts";
import { buildThinOrcaCliScript } from "./work-group-thin-cli.ts";

const SHA = "a".repeat(64);
const GROUP = "wg-101-abc123";

function makeRoster(overrides: {
  readonly issueNumber?: number;
  readonly issueQueue?: readonly number[];
  readonly completedIssues?: readonly number[];
} = {}) {
  return WorkGroupRosterDocSchema.parse({
    groupId: GROUP,
    projectId: "other",
    issueNumber: overrides.issueNumber ?? 101,
    issueQueue: overrides.issueQueue ?? [],
    completedIssues: overrides.completedIssues ?? [],
    leadTerminalId: "m1:t1",
    configVersion: SHA,
    createdAt: "2026-12-21T00:00:00.000Z",
    members: [],
    worktrees: [],
  });
}

describe("normalizeStartIssueQueue", () => {
  it("returns empty queue when omitted or empty", () => {
    expect(normalizeStartIssueQueue(101)).toEqual({ ok: true, issueQueue: [] });
    expect(normalizeStartIssueQueue(101, [])).toEqual({ ok: true, issueQueue: [] });
  });

  it("keeps queue starting with issueNumber and prepends issueNumber when absent", () => {
    expect(normalizeStartIssueQueue(101, [101, 102, 103])).toEqual({ ok: true, issueQueue: [101, 102, 103] });
    expect(normalizeStartIssueQueue(101, [102, 103])).toEqual({ ok: true, issueQueue: [101, 102, 103] });
  });

  it("rejects duplicates, non-head issueNumber, and overflow after prepend", () => {
    expect(normalizeStartIssueQueue(101, [101, 102, 101]).ok).toBe(false);
    expect(normalizeStartIssueQueue(102, [101, 102, 103]).ok).toBe(false);
    const hundredWithoutHead = [...Array(WORK_GROUP_ISSUE_QUEUE_MAX).keys()].map((i) => i + 200);
    expect(normalizeStartIssueQueue(101, hundredWithoutHead).ok).toBe(false);
  });
});

describe("formatLeadNameForIssue", () => {
  it("replaces existing #issue tag, appends when missing, and defaults when empty", () => {
    expect(formatLeadNameForIssue("lead-1098 #101", 102)).toBe("lead-1098 #102");
    expect(formatLeadNameForIssue("lead-1098", 102)).toBe("lead-1098 #102");
    expect(formatLeadNameForIssue(undefined, 102)).toBe("lead #102");
  });
});

describe("extractUniqueIssueNumberFromSummary", () => {
  it("extracts a single issue number and ignores URL fragments or #0", () => {
    expect(extractUniqueIssueNumberFromSummary("完成 #102，PR 已合入")).toEqual({ kind: "ok", issueNumber: 102 });
    expect(extractUniqueIssueNumberFromSummary("完成#103 https://example.com/p/1#2 #0")).toEqual({ kind: "ok", issueNumber: 103 });
    expect(extractUniqueIssueNumberFromSummary("完成 #102 和 #102")).toEqual({ kind: "ok", issueNumber: 102 });
    expect(extractUniqueIssueNumberFromSummary("做完了，检查全绿")).toEqual({ kind: "missing" });
    expect(extractUniqueIssueNumberFromSummary("完成 #101 和 #102")).toEqual({ kind: "ambiguous", issues: [101, 102] });
  });
});

describe("validateDoneIssueForRoster", () => {
  it("accepts matching head and rejects ambiguous/missing/mismatched reports with current head", () => {
    const queued = makeRoster({ issueNumber: 102, issueQueue: [102, 103] });
    expect(validateDoneIssueForRoster(queued, true, "done", 102)).toEqual({ ok: true, advanceFromIssue: 102 });
    expect(validateDoneIssueForRoster(queued, true, "完成 #102")).toEqual({ ok: true, advanceFromIssue: 102 });
    expect(validateDoneIssueForRoster(queued, false, "worker done without ticket")).toEqual({ ok: true });

    const ambiguous = validateDoneIssueForRoster(queued, true, "完成 #102 和 #103");
    expect(ambiguous.ok ? "" : ambiguous.message).toContain("102");

    const mismatch = validateDoneIssueForRoster(queued, false, "worker done", 999);
    expect(mismatch.ok ? "" : mismatch.message).toContain("102");
  });

  it("rejects explicit mismatched issueNumber even on unqueued groups", () => {
    const unqueued = makeRoster({ issueNumber: 55, issueQueue: [] });
    expect(validateDoneIssueForRoster(unqueued, true, "plain done")).toEqual({ ok: true });
    expect(validateDoneIssueForRoster(unqueued, true, "plain done", 55)).toEqual({ ok: true });
    const bad = validateDoneIssueForRoster(unqueued, true, "plain done", 56);
    expect(bad.ok ? "" : bad.message).toContain("55");
  });

  it("never advances for a member and accepts only issues related to the group or its own ticket", () => {
    const queued = { ...makeRoster({ issueNumber: 102, issueQueue: [102, 103], completedIssues: [101] }), worktrees: [{ machineCode: "m1", branch: "b", issueNumber: 201 }] };
    for (const issue of [101, 102, 103, 201]) expect(validateDoneIssueForRoster(queued, false, "part done", issue)).toEqual({ ok: true });
    expect(validateDoneIssueForRoster(queued, false, "part done", 301, "301")).toEqual({ ok: true });
    const refused = validateDoneIssueForRoster(queued, false, "part done", 301, "302");
    expect(refused.ok ? "" : refused.message).toMatch(/#301 .*#102/u);
    expect(validateDoneIssueForRoster(queued, true, "all done", 301, "301").ok).toBe(false);
  });
});

describe("queue helpers and thin CLI generation", () => {
  it("deduplicates and caps completedIssues and formats wake text with remaining queue", () => {
    const full = [...Array(WORK_GROUP_COMPLETED_ISSUES_MAX).keys()].map((i) => i + 1);
    const next = appendCompletedIssue(full, 999);
    expect(next).toHaveLength(WORK_GROUP_COMPLETED_ISSUES_MAX);
    expect(next.at(-1)).toBe(999);
    expect(appendCompletedIssue([101, 102], 101)).toEqual([101, 102]);
    expect(
      formatQueueAdvanceWakeText({
        baseText: "[wg] t1 (lead) done #1: ok",
        completedIssue: 101,
        nextIssue: 102,
        remainingIssues: [102, 103],
      }),
    ).toContain("Please continue with #102.");
  });

  it("includes queue, issue-queue, and report issue-number/ticket support in thin CLI script", () => {
    const script = buildThinOrcaCliScript();
    expect(script).toContain('if (cmd === "queue")');
    expect(script).toContain('"issue-queue", "queue"');
    expect(script).toContain('"issue-number", "ticket"');
    expect(script).toContain('`/work-groups/${encodeURIComponent(groupId)}/queue`');
  });
});
