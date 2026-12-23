import { expect, it } from "vitest";
import { validateContractMetadata } from "../api-definition/procedure-validate.ts";
import {
  AcquireSlotInputSchema,
  HerdrDocNameSchema,
  ORCA_SLOTS_DOC_NAME,
  SlotScopeSchema,
  WORK_GROUPS_INDEX_DOC_NAME,
} from "./slot-schemas.ts";
import {
  MergeWorkGroupInputSchema,
  MergeWorkGroupOutputSchema,
  WORK_GROUPS_MERGES_DOC_NAME,
} from "./work-group-merge-schemas.ts";
import {
  ReportWorkGroupInputSchema,
  WorkGroupInboxEntrySchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
} from "./work-group-schemas.ts";
import {
  SupervisorNoticeSchema,
  WaitAllWorkGroupsInputSchema,
  WaitAllWorkGroupsOutputSchema,
} from "./work-group-supervisor-schemas.ts";
import { contract } from "../index.ts";

it("enforces <= 32 lowercase doc names for owg-, oin-, owg-index, orca-slots, and orca-merges", () => {
  expect(HerdrDocNameSchema.parse(ORCA_SLOTS_DOC_NAME)).toBe("orca-slots");
  expect(HerdrDocNameSchema.parse(WORK_GROUPS_INDEX_DOC_NAME)).toBe("owg-index");
  expect(HerdrDocNameSchema.parse(WORK_GROUPS_MERGES_DOC_NAME)).toBe("orca-merges");
  expect(MergeWorkGroupInputSchema.parse({ groupId: "wg-1056-a1b2c3", pr: 42 })).toEqual({
    groupId: "wg-1056-a1b2c3",
    pr: 42,
    wait: true,
  });
  expect(MergeWorkGroupInputSchema.safeParse({ groupId: "wg-1056-a1b2c3", pr: 0 }).success).toBe(false);
  expect(MergeWorkGroupInputSchema.safeParse({ groupId: "wg-1056-a1b2c3", pr: 1, waitMinutes: 1441 }).success).toBe(false);
  expect(
    MergeWorkGroupOutputSchema.safeParse({
      groupId: "wg-1056-a1b2c3",
      prNumber: 42,
      prUrl: "https://github.com/acme/widgets/pull/42",
      repoSlug: "acme/widgets",
      headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d",
      method: "merge_queue",
      status: "waiting",
      enqueued: true,
      inboxSeq: null,
      failedChecks: [],
      summary: "waiting",
    }).success,
  ).toBe(true);
  expect(workGroupRosterDocName("wg-123456-a3f9c1")).toBe("owg-wg-123456-a3f9c1");
  expect(workGroupInboxDocName("wg-123456-a3f9c1")).toBe("oin-wg-123456-a3f9c1");
  expect(HerdrDocNameSchema.safeParse("owg-wg-123456-ABCDEF").success).toBe(false);
  expect(HerdrDocNameSchema.safeParse("a".repeat(33)).success).toBe(false);
  expect(() => workGroupRosterDocName("wg-1234567890123456789-a3f9c1")).toThrow();
});

it("validates project and resource slot scopes and defaults optional limit", () => {
  expect(SlotScopeSchema.parse("project:repo:0123456789abcdef")).toBe("project:repo:0123456789abcdef");
  expect(SlotScopeSchema.parse("resource:box2-core-id:gemini_app")).toBe("resource:box2-core-id:gemini_app");
  expect(SlotScopeSchema.parse("resource:m1:gemini_app:agy-helium")).toBe("resource:m1:gemini_app:agy-helium");
  expect(SlotScopeSchema.safeParse("unknown:scope").success).toBe(false);
  expect(
    AcquireSlotInputSchema.parse({ scope: "resource:m1:gemini_app", holder: "m1:t1" }),
  ).toEqual({ scope: "resource:m1:gemini_app", holder: "m1:t1" });
});

it("strictly validates report payloads and compact inbox entry fields", () => {
  const validDone = {
    kind: "done" as const,
    summary: "Implemented",
    links: ["https://example.com/org/repo/pull/1"],
    evidence: "All checks passed",
  };
  expect(ReportWorkGroupInputSchema.safeParse({ groupId: "wg-805-a1b2c3", from: "m2:t5", seq: 1, report: validDone }).success).toBe(true);
  expect(ReportWorkGroupInputSchema.safeParse({ groupId: "wg-805-a1b2c3", from: "m2:t5", seq: 0, report: validDone }).success).toBe(false);
  expect(
    WorkGroupInboxEntrySchema.safeParse({
      id: "box2/t5#1",
      seq: 1,
      time: "2026-12-18T10:00:00.000Z",
      from: "m2:t5",
      role: "worker",
      kind: "done",
      summary: "Implemented",
      links: ["https://example.com/org/repo/pull/1"],
      read: false,
      evidence: "forbidden long body",
    }).success,
  ).toBe(false);
});

it("passes validateContractMetadata for workGroups and slots on unified contract", () => {
  expect(validateContractMetadata({ workGroups: contract.workGroups, slots: contract.slots })).toEqual([]);
});

it("validates waitAll input defaults, fractional timeoutSeconds, and SupervisorNotice fields", () => {
  expect(WaitAllWorkGroupsInputSchema.parse({})).toEqual({
    timeoutSeconds: 30,
    includeMainAhead: true,
  });
  expect(WaitAllWorkGroupsInputSchema.parse({ timeoutSeconds: 0.3, groupIds: ["wg-1030-abc123"], includeMainAhead: false })).toEqual({
    timeoutSeconds: 0.3,
    groupIds: ["wg-1030-abc123"],
    includeMainAhead: false,
  });
  expect(WaitAllWorkGroupsInputSchema.safeParse({ timeoutSeconds: 0 }).success).toBe(false);
  expect(WaitAllWorkGroupsInputSchema.safeParse({ timeoutSeconds: 3601 }).success).toBe(false);
  const notice = SupervisorNoticeSchema.parse({
    kind: "lead_stalled",
    dedupeKey: "stall:wg-1030-abc123:t1:1000",
    time: "2026-12-20T08:00:00.000Z",
    summary: "Lead stalled",
    groupId: "wg-1030-abc123",
    terminal: "t1",
  });
  expect(notice.links).toEqual([]);
  expect(
    WaitAllWorkGroupsOutputSchema.parse({ timedOut: false, reason: "notices", notices: [notice] }).notices,
  ).toHaveLength(1);
});

it("reads rosters whose pinned roles predate tiers, fallbacks, and extends (#1160)", () => {
  const role = {
    id: "lead", layer: 2, displayName: "Lead", summary: "Leads.", invocation: "cli", aiProgram: "agy", model: "gemini-4-neon-high",
    canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
  };
  const roster = WorkGroupRosterDocSchema.parse({
    groupId: "wg-1-abc123", projectId: "repo:0123456789abcdef", issueNumber: 1, leadTerminalId: "t1", configVersion: "a".repeat(64),
    createdAt: "2026-12-20T08:00:00.000Z", members: [], pinnedTables: { roles: [role], aiPrograms: [], workflow: [] },
  });
  expect(roster.pinnedTables?.roles).toEqual([role]);
});
