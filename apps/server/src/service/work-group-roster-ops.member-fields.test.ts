import { isDeepStrictEqual } from "node:util";
import {
  WorkGroupDocGroupIdSchema,
  WorkGroupMemberRecordSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type WorkGroupMemberRecord,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { deliverWorkGroupReport } from "./work-group-inbox.ts";
import { clearMemberStagedDirInRoster } from "./work-group-roster-ops.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-fields");
const NOW = "2026-12-21T00:00:00.000Z";
const NO_REMOTES: MachineLookupContext = { byCode: new Map(), byName: new Map() };

/** 契约字段表里的每一样都要有值；花名册加了新字段而这里没补，下面的核对会先红。 */
const FULL_MEMBER = {
  terminalId: "m1:t5",
  address: "t5",
  role: "worker",
  deliveredReportSeq: 1,
  aiProgram: "agy",
  model: "gemini-helium-high",
  degradedToSameVendor: true,
  sameVendorReview: true,
  accountSelection: {
    strategy: "quota_and_load",
    quotaDataStatus: "ok",
    selectedAlias: "acct-a",
    borrowedExpiring: true,
    totalCandidates: 2,
    skippedByReason: { quota_exhausted: 1 },
    skippedSample: [{ accountAlias: "acct-b", reason: "quota_exhausted", liveLoad: 1 }],
  },
  modelTier: "medium",
  rootRoleId: "worker",
  fallbackSelection: { selected: "backup", skipped: [{ candidate: null, reason: "no_account_available" }] },
  agentId: "m1:t5",
  stagedDir: "/tmp/staged/worker-a",
  closed: {
    closedAt: NOW, issueNumber: 101, cwd: "/srv/home", launchArgs: ["--effort", "high"], aiProgram: "agy",
    model: "gemini-helium-high", effort: "high", sessionId: "0f0e0d0c-1111-4222-8333-444455556666",
  },
};
const OTHER_MEMBER = { ...FULL_MEMBER, terminalId: "m1:t6", address: "t6", agentId: "m1:t6", stagedDir: "/tmp/staged/worker-b" };
/** 修好之前已经丢了字段的旧记录：只剩四样。 */
const STRIPPED_MEMBER = { terminalId: "m1:t7", address: "t7", role: "worker", deliveredReportSeq: 1 };

function setupCore(members: readonly object[]): FakeWorkGroupCore {
  const core = new FakeWorkGroupCore("/tmp/work-member-fields");
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: "repo:abcdef0123456789", issueNumber: 101, leadTerminalId: "m1:t1",
    configVersion: "a".repeat(64), createdAt: NOW, members, worktrees: [],
  });
  core.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries: [] });
  return core;
}

function readMembers(core: FakeWorkGroupCore): readonly WorkGroupMemberRecord[] {
  return WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(GROUP_ID)).value).members;
}

/** 按契约字段表逐个核：返回值跟原来不一样（含丢了）的字段名。 */
function changedFields(before: object, after: WorkGroupMemberRecord | undefined): string[] {
  const was = new Map<string, unknown>(Object.entries(before));
  const now = new Map<string, unknown>(Object.entries(after ?? {}));
  const fields = Object.keys(WorkGroupMemberRecordSchema.shape);
  expect(fields.filter((field) => was.get(field) === undefined), "样例成员缺了契约里的字段，请补上").toEqual([]);
  return fields.filter((field) => !isDeepStrictEqual(was.get(field), now.get(field)));
}

async function reportOnce(core: FakeWorkGroupCore, from: string, entryId: string): Promise<void> {
  const outcome = await deliverWorkGroupReport({
    herdrClient: core.client, herdrDispatch: core.dispatch, groupId: GROUP_ID,
    fromRef: from, resolvedMember: resolveTerminalRef(from, NO_REMOTES),
    role: "reviewer", seq: 2, kind: "done", summary: "done #101", links: ["https://example.com/pr/1"],
    recoveredFromLabel: false, nowIso: NOW, machineCtx: NO_REMOTES,
  });
  expect(outcome).toEqual({ ok: true, deduplicated: false, deliveredReportSeq: 2, entryId });
}

it("上报只更新上报序号：契约字段表里的其余字段一样不少，别的成员不动，已丢字段的旧记录不补", async () => {
  const core = setupCore([FULL_MEMBER, OTHER_MEMBER, STRIPPED_MEMBER]);
  await reportOnce(core, "m1:t5", "t5#2");
  await reportOnce(core, "m1:t7", "t7#2");

  const [reported, other, stripped] = readMembers(core);
  expect(changedFields(FULL_MEMBER, reported)).toEqual(["deliveredReportSeq"]);
  expect(reported?.deliveredReportSeq).toBe(2);
  expect(changedFields(OTHER_MEMBER, other)).toEqual([]);
  expect(stripped).toStrictEqual({ ...STRIPPED_MEMBER, deliveredReportSeq: 2 });
});

it("终端换了地址再上报：地址跟着更新，契约字段表里的其余字段一样不少", async () => {
  const moved = { ...FULL_MEMBER, address: "old-box/t5" };
  const core = setupCore([moved]);
  await reportOnce(core, "m1:t5", "t5#2");

  const members = readMembers(core);
  expect(members).toHaveLength(1);
  expect(changedFields(moved, members[0])).toEqual(["address", "deliveredReportSeq"]);
  expect(members[0]?.address).toBe("t5");
});

it("清掉临时目录只去掉 stagedDir：契约字段表里的其余字段一样不少，别的成员不动", async () => {
  const core = setupCore([FULL_MEMBER, OTHER_MEMBER]);
  const cleared = await clearMemberStagedDirInRoster({
    herdrClient: core.client, herdrDispatch: core.dispatch, groupId: GROUP_ID, terminalId: "m1:t5", machineCtx: NO_REMOTES,
  });

  expect(cleared).toBe(true);
  const [target, other] = readMembers(core);
  expect(changedFields(FULL_MEMBER, target)).toEqual(["stagedDir"]);
  expect(target?.stagedDir).toBeUndefined();
  expect(changedFields(OTHER_MEMBER, other)).toEqual([]);
});
