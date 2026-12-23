import { WorkGroupDocGroupIdSchema, workGroupRosterDocName } from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { createMemoryBoard } from "./board-service-memory-test-fixture.ts";
import { disbandWorkGroupInDocs } from "./work-group-roster-ops.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-abc001");
const NOW = "2026-12-23T00:00:00.000Z";
const SHA = "a".repeat(40);
const REGISTRY = "/reg/workers.json";
const GONE = "/srv/wt/gone";
const MERGED = "/srv/wt/merged";
const MOVED = "/srv/wt/moved";
const DIRTY = "/srv/wt/dirty";

/** 四个目录登记的都是 feat/1：一个已经不在，一个三样都过，一个换了分支，一个有没提交的改动。 */
function answer(argv: readonly string[]): HerdrExecResult {
  const [program, , dir, verb] = argv;
  if (program === "test") return fakeHcExecResult({ code: argv.includes(GONE) ? 1 : 0 });
  if (program === "gh") return fakeHcExecResult({ stdout: JSON.stringify([{ number: 1, state: "MERGED", headRefOid: SHA }]) });
  if (program !== "git") return fakeHcExecResult();
  if (verb === "symbolic-ref") return fakeHcExecResult({ stdout: `refs/heads/${dir === MOVED ? "feat/2" : "feat/1"}\n` });
  if (verb === "rev-parse") return fakeHcExecResult({ stdout: `${SHA}\n` });
  if (verb === "status" && dir === DIRTY) return fakeHcExecResult({ stdout: "?? new.md\n" });
  return fakeHcExecResult();
}

it("解散：只有确实不在了的目录才拿去剔桌面工人注册表，没收的一个都不带", async () => {
  const core = new FakeWorkGroupCore("/srv/home");
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: "repo:0123456789abcdef", issueNumber: 101, leadTerminalId: "m1:t1", configVersion: "0".repeat(64), createdAt: NOW, members: [],
    worktrees: [GONE, MERGED, MOVED, DIRTY].map((worktreePath) => ({ machineCode: "m1", branch: "feat/1", repoPath: "/srv/repo-roster-ops", worktreePath })),
  });
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  onTestFinished(() => { store.close(); });
  const calls: (readonly string[])[] = [];
  const execOnMachine = ({ argv }: RemoteExecParams) => { calls.push(argv); return Promise.resolve(answer(argv)); };

  const result = await disbandWorkGroupInDocs({
    herdrClient: { ...core.client, execOnMachine }, herdrDispatch: core.dispatch, boardService: createMemoryBoard().service, store,
    configVersion: "0".repeat(64), desktopRegistryPath: () => REGISTRY, logger: createNoopLogger(), nowIso: NOW,
  }, { groupId: GROUP_ID });

  expect(result.worktrees.map(({ worktreePath, status }) => [worktreePath, status])).toEqual([
    [GONE, "already_absent"], [MERGED, "removed"], [MOVED, "branch_changed_preserved"], [DIRTY, "dirty_preserved"],
  ]);
  // 剔除脚本自己会查目录还在不在，看文件结果分不出对错，所以看发出去的参数：删之前解析全部，删之后只剔不在了的。
  const registryPaths = calls.filter((argv) => argv[0] === "sh" && argv[5] === REGISTRY).map((argv) => argv.slice(6));
  expect(registryPaths).toEqual([[GONE, MERGED, MOVED, DIRTY], [GONE, MERGED]]);
});
