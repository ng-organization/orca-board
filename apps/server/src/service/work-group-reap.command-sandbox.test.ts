// 验收测试：清角色目录的另外几处（标准 8、标准 9「清目录漏掉产出目录」）：按单收、解散时收、撤掉起到一半的。
// 产出目录不登记，名字由角色目录推出来；没清干净的那条登记要留着，下次再清。
import { describe, expect, it } from "vitest";
import { WorkGroupDocGroupIdSchema, WorkGroupRosterDocSchema, workGroupRosterDocName } from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { cleanupDisbandedRosterAssets } from "./work-group-disband-cleanup.ts";
import { reapMergedIssueResources } from "./work-group-reap.ts";
import { removeStagedRoleDir } from "./work-group-staging.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-1505-a1b2c3");
const ISSUE = 1505;
const PENDING = "/tmp/orca-role.PendingA12";
const MEMBER = "/tmp/orca-role.MemberB345";
const outputOf = (roleDir: string): string => roleDir.replace("orca-role.", "orca-out.");

/** 记下要删的路径；`stuck` 里带的那种删不掉。 */
function createWorld(stuck: string | null = null) {
  const core = new FakeWorkGroupCore("/srv/work");
  const removed: string[] = [];
  const client = {
    ...core.client,
    execOnMachine: (params: RemoteExecParams) => {
      if (params.argv[0] !== "rm") return Promise.resolve(fakeHcExecResult());
      const paths = params.argv.slice(1).filter((arg) => arg.startsWith("/"));
      if (stuck !== null && paths.some((path) => path.includes(stuck))) return Promise.resolve(fakeHcExecResult({ code: 1 }));
      removed.push(...paths);
      return Promise.resolve(fakeHcExecResult());
    },
  };
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: "repo:0123456789abcdef", issueNumber: ISSUE, issueQueue: [], completedIssues: [],
    leadTerminalId: "m1:t1", configVersion: "a".repeat(64), createdAt: "2026-12-21T00:00:00.000Z",
    members: [{ terminalId: "m1:t8", address: "t8", role: "reviewer", deliveredReportSeq: 0, agentId: "m1:t8", stagedDir: MEMBER }],
    worktrees: [], scratchDirs: [],
    pendingCleanupDirs: [{ machineCode: "m1", dirPath: PENDING, agentId: "m1:t8", issueNumber: ISSUE }],
    isolatedSessions: [],
  });
  const roster = () => WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(GROUP_ID)).value);
  const reap = () => reapMergedIssueResources(
    {
      herdrClient: client, herdrDispatch: core.dispatch,
      boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m1" },
      logger: createNoopLogger(), nowIso: "2026-12-21T00:00:00.000Z",
    },
    { groupId: GROUP_ID },
  );
  return { core, client, removed, roster, reap };
}

describe("标准 8：清角色目录的地方，产出目录一起清", () => {
  it("按单收：待清理目录和退出成员的角色目录，连各自的产出目录", async () => {
    const world = createWorld();
    await world.reap();
    expect(world.removed).toEqual(expect.arrayContaining([PENDING, outputOf(PENDING), MEMBER, outputOf(MEMBER)]));
    expect(world.roster().pendingCleanupDirs).toEqual([]);
    expect(world.roster().members.map((member) => member.stagedDir)).toEqual([undefined]);
  });

  it("产出目录没删掉：两条登记都留着，下次再清", async () => {
    const world = createWorld("orca-out.");
    await world.reap();
    expect(world.roster().pendingCleanupDirs.map((item) => item.dirPath)).toEqual([PENDING]);
    expect(world.roster().members.map((member) => member.stagedDir)).toEqual([MEMBER]);
  });

  it("解散组时收", async () => {
    const world = createWorld();
    await cleanupDisbandedRosterAssets(
      { herdrClient: world.client, logger: createNoopLogger() },
      world.roster(), { byCode: new Map(), byName: new Map() },
    );
    expect(world.removed).toEqual(expect.arrayContaining([PENDING, outputOf(PENDING)]));
  });

  it.each([
    { label: "主控机", machine: "m1", isLocal: true },
    { label: "远端", machine: "box2", isLocal: false },
  ])("投放层删角色目录（$label）", async ({ machine, isLocal }) => {
    const world = createWorld();
    await removeStagedRoleDir(world.client, machine, isLocal, PENDING);
    expect(world.removed.toSorted()).toEqual([outputOf(PENDING), PENDING]);
  });

  it("认不出名字的旧登记只删它自己", async () => {
    const world = createWorld();
    await removeStagedRoleDir(world.client, "m1", true, "/tmp/orca-role-legacy");
    expect(world.removed).toEqual(["/tmp/orca-role-legacy"]);
  });
});
