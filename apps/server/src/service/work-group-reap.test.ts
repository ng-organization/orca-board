import { describe, expect, it, vi } from "vitest";
import { WorkGroupInboxDocSchema, WorkGroupRosterDocSchema } from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { reapMergedIssueResources, reapRosterResources } from "./work-group-reap.ts";

const GROUP_ID = "wg-1145-a1b2c3";
const ISSUE = 1145;
const UNSAFE_PATHS = [
  "/",
  "///",
  "/.",
  "relative/path",
  "/srv/scratch/../etc",
  "/srv/scratch/foo/..",
  "/srv/scratch/bad\nline",
  "/srv/scratch/bad\0nul",
] as const;

describe("work-group-reap execRmRf path safety (#1145 review)", () => {
  it.each(UNSAFE_PATHS)("skips unsafe path %j without invoking rm and logs warn", async (badPath) => {
    const core = new FakeWorkGroupCore("/srv/work");
    const execCalls: RemoteExecParams[] = [];
    const warn = vi.fn();
    const logger: ServerLogger = { ...createNoopLogger(), warn };
    core.writeDocDirect(`owg-${GROUP_ID}`, {
      groupId: GROUP_ID,
      projectId: "repo:0123456789abcdef",
      issueNumber: ISSUE,
      issueQueue: [],
      completedIssues: [],
      leadTerminalId: "m1:t1",
      configVersion: "a".repeat(64),
      createdAt: "2026-12-21T00:00:00.000Z",
      members: [],
      worktrees: [],
      scratchDirs: [{ machineCode: "m1", path: badPath, issueNumber: ISSUE }],
      pendingCleanupDirs: [{ machineCode: "m1", dirPath: badPath, issueNumber: ISSUE }],
      isolatedSessions: [],
    });
    const client = {
      ...core.client,
      execOnMachine: (params: RemoteExecParams) => {
        execCalls.push(params);
        return Promise.resolve(fakeHcExecResult());
      },
    };
    await reapMergedIssueResources(
      {
        herdrClient: client,
        herdrDispatch: core.dispatch,
        boardService: { listMachineStates: () => [] },
        store: { ensureMachineCode: () => "m1" },
        logger,
        nowIso: "2026-12-21T00:00:00.000Z",
      },
      { groupId: GROUP_ID, completedIssue: ISSUE },
    );
    expect(execCalls.some((call) => call.argv[0] === "rm")).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "work_group_reap_rm_unsafe_path",
      expect.objectContaining({ machine: "m1", dirPath: badPath }),
    );
    expect(core.readDoc(`owg-${GROUP_ID}`).value).toMatchObject({
      scratchDirs: [{ machineCode: "m1", path: badPath, issueNumber: ISSUE }],
      pendingCleanupDirs: [{ machineCode: "m1", dirPath: badPath, issueNumber: ISSUE }],
    });
  });
});

const SHA = "a".repeat(40);

describe("没收的工作目录什么时候告诉负责人 (#1379)", () => {
  /** 组里现在办 1145、排着 1146、报完过 90；登记一个 `issueNumber` 的目录，收一轮，返回收件箱条数和叫醒次数。 */
  async function collect(params: { readonly issueNumber?: number; readonly merged: boolean; readonly byIssue?: number }) {
    const core = new FakeWorkGroupCore("/srv/work");
    const info = vi.fn();
    const worktree = { machineCode: "m1", branch: "feat/1", repoPath: "/srv/repo-notice", worktreePath: "/srv/wt/one", ...(params.issueNumber !== undefined ? { issueNumber: params.issueNumber } : {}) };
    const roster = WorkGroupRosterDocSchema.parse({
      groupId: GROUP_ID, projectId: "repo:0123456789abcdef", issueNumber: ISSUE, issueQueue: [1146], completedIssues: [90], leadTerminalId: "m1:t1",
      configVersion: "a".repeat(64), createdAt: "2026-12-21T00:00:00.000Z", members: [], worktrees: [worktree],
    });
    core.writeDocDirect(`owg-${GROUP_ID}`, roster);
    core.writeDocDirect(`oin-${GROUP_ID}`, { groupId: GROUP_ID, entries: [] });
    await core.addTerminal("m1:t1", {}, "/srv/work");
    // 目录现在停在别的分支上；登记的分支合没合入由 merged 定。
    const answers = { gh: params.merged ? JSON.stringify([{ number: 1, state: "MERGED", headRefOid: SHA }]) : "[]", "symbolic-ref": "refs/heads/feat/2\n", "rev-parse": `${SHA}\n`, cherry: `+ ${SHA}\n` };
    const execOnMachine = ({ argv }: RemoteExecParams) =>
      Promise.resolve(fakeHcExecResult({ stdout: argv[0] === "realpath" ? `${argv[1] ?? ""}\n` : Object.entries(answers).find(([verb]) => argv.includes(verb))?.[1] ?? "" }));
    const deps = {
      herdrClient: { ...core.client, execOnMachine }, herdrDispatch: core.dispatch, boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m1" },
      logger: { ...createNoopLogger(), info }, nowIso: "2026-12-21T00:00:00.000Z",
    };
    await reapRosterResources(deps, { roster, terminals: [], machineCtx: { byCode: new Map(), byName: new Map() }, scope: { issueNumber: params.byIssue ?? null, worktrees: true } });
    expect(info, "日志照旧记").toHaveBeenCalledWith("work_group_reap_worktree_skipped", expect.objectContaining({ worktreePath: "/srv/wt/one", reason: params.merged ? "branch_changed" : "unmerged_commits" }));
    return { entries: WorkGroupInboxDocSchema.parse(core.readDoc(`oin-${GROUP_ID}`).value).entries.length, wakes: core.sendsTo("m1:t1").length };
  }

  it.each([
    { when: "分支已合入，单还在办", issueNumber: ISSUE, merged: true, told: 1 },
    { when: "分支没合入，单已报过做完", issueNumber: 90, merged: false, told: 1 },
    { when: "分支没合入，单还在办", issueNumber: ISSUE, merged: false, told: 0 },
    { when: "分支没合入，单在排队", issueNumber: 1146, merged: false, told: 0 },
    { when: "分支没合入，单没报完也不在办", issueNumber: 77, merged: false, told: 0 },
    { when: "分支没合入，没登记单号", merged: false, told: 0 },
  ])("巡检：$when → 通知 $told 次", async ({ told, ...params }) => {
    expect(await collect(params)).toEqual({ entries: told, wakes: told });
  });

  it("按单回收：分支没合入也通知", async () => {
    expect(await collect({ issueNumber: ISSUE, merged: false, byIssue: ISSUE })).toEqual({ entries: 1, wakes: 1 });
  });
});

describe("真删之前最后再看一次活终端 (#1379)", () => {
  it.each([
    { when: "进来一个新终端", enter: (core: FakeWorkGroupCore) => core.addTerminal("m1:t9", {}, "/srv/wt/one"), lost: false, reason: "live_terminal_inside" },
    { when: "终端名单取不到了", enter: () => Promise.resolve(), lost: true, reason: "terminal_check_failed" },
  ])("前面都过，问 GitHub 那会儿$when：一条删除命令都不发", async ({ enter, lost, reason }) => {
    const core = new FakeWorkGroupCore("/srv/work");
    const info = vi.fn();
    const calls: string[] = [];
    let asked = false;
    core.writeDocDirect(`owg-${GROUP_ID}`, {
      groupId: GROUP_ID, projectId: "repo:0123456789abcdef", issueNumber: ISSUE, leadTerminalId: "m1:t1", configVersion: "a".repeat(64), createdAt: "2026-12-21T00:00:00.000Z",
      members: [], worktrees: [{ machineCode: "m1", branch: "feat/1", repoPath: "/srv/repo-late", worktreePath: "/srv/wt/one", issueNumber: ISSUE }],
    });
    const execOnMachine = async ({ argv }: RemoteExecParams) => {
      calls.push(argv.join(" "));
      if (argv[0] === "realpath") return fakeHcExecResult({ stdout: `${argv[1] ?? ""}\n` });
      if (argv[0] === "gh") {
        asked = true;
        await enter(core);
        return fakeHcExecResult({ stdout: JSON.stringify([{ number: 1, state: "MERGED", headRefOid: SHA }]) });
      }
      return fakeHcExecResult({ stdout: argv.includes("symbolic-ref") ? "refs/heads/feat/1\n" : argv.includes("rev-parse") ? `${SHA}\n` : "" });
    };
    const herdrClient = { ...core.client, execOnMachine, listTerminals: (all?: boolean) => (lost && asked ? Promise.reject(new Error("connection lost")) : core.client.listTerminals(all)) };
    await reapMergedIssueResources({
      herdrClient, herdrDispatch: core.dispatch, boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m1" }, logger: { ...createNoopLogger(), info }, nowIso: "2026-12-21T00:00:00.000Z",
    }, { groupId: GROUP_ID, completedIssue: ISSUE });
    expect(info).toHaveBeenCalledWith("work_group_reap_worktree_skipped", expect.objectContaining({ reason }));
    expect(calls.filter((call) => / worktree (?:remove|prune)| branch -D/u.test(call))).toEqual([]);
  });
});
