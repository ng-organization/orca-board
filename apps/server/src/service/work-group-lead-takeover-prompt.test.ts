import { WorkGroupRosterDocSchema, type WorkGroupInboxEntry } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { buildLeadTakeoverUpdate } from "./work-group-lead-takeover-prompt.ts";

const roster = WorkGroupRosterDocSchema.parse({
  groupId: "wg-1-abc123", projectId: "repo:0123456789abcdef", issueNumber: 1, issueQueue: [], completedIssues: [], leadTerminalId: "m1:t1", configVersion: "a".repeat(64),
  createdAt: "2026-12-24T00:00:00.000Z", members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
});
const base: WorkGroupInboxEntry = {
  id: "t5#1", seq: 1, time: "2026-12-24T00:00:00.000Z", from: "m1:t5", role: "worker", kind: "stuck", summary: "placeholder-words", links: [], read: false,
};

describe("补充说明", () => {
  it("接手说明里只有占位、正式那句随后才到：正式那句写进补充", () => {
    const text = buildLeadTakeoverUpdate({
      roster, outdated: false, warned: false,
      shown: [{ ...base, recoveredFromLabel: true }], latest: [{ ...base, summary: "real-words" }],
    });
    expect(text).toContain("real-words");
  });

  it("没有变化就不补", () => {
    expect(buildLeadTakeoverUpdate({ roster, outdated: false, warned: false, shown: [base], latest: [base] })).toBeNull();
  });
});
