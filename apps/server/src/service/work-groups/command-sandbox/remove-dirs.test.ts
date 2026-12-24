// 删产出目录的几道防误删（#1505）。真跑 `rm`，只对着这次自己在 /tmp 里建的目录。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WorkGroupDocGroupIdSchema, WorkGroupRosterDocSchema, workGroupRosterDocName } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../../../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../../../adapters/herdr-types.ts";
import { createNoopLogger } from "../../../adapters/logger.ts";
import { FakeWorkGroupCore } from "../../../testing/work-groups-805-core-test-fixture.ts";
import { execRmRf } from "../../work-group-cleanup-exec.ts";
import { reapMergedIssueResources } from "../../work-group-reap.ts";
import { outputDirPathFor } from "./output-dir.ts";

const made: string[] = [];
const locked: string[] = [];

afterEach(() => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(`/tmp/${prefix}`);
  made.push(dir);
  return dir;
}

function dirAt(path: string): string {
  mkdirSync(path, { recursive: true });
  made.push(path);
  return path;
}

/** 角色目录和它的产出目录，都真建出来。 */
function rolePair(): { readonly role: string; readonly output: string } {
  const role = temp("orca-role.");
  return { role, output: dirAt(outputDirPathFor(role)) };
}

const removed: string[] = [];
const client = {
  execOnMachine: (params: RemoteExecParams) => {
    const [program = "", ...args] = params.argv;
    const paths = args.filter((arg) => arg.startsWith("/"));
    if (program !== "rm" || !paths.every((path) => path.startsWith("/tmp/orca-"))) throw new Error("unexpected command");
    removed.push(...paths);
    return Promise.resolve(fakeHcExecResult({ code: spawnSync("/bin/rm", args).status ?? 1 }));
  },
};
const run = (path: string) => execRmRf({ herdrClient: client, logger: createNoopLogger() }, "m1", path);

/** 里面放一个删不动的子目录，`rm -rf` 就会失败。 */
function lock(dir: string): void {
  const inner = dirAt(join(dir, "locked"));
  writeFileSync(join(inner, "kept"), "x");
  chmodSync(inner, 0o500);
  locked.push(inner);
}

describe("只有角色目录本身才顺带删产出目录", () => {
  it.each([
    { label: "验收的临时目录", make: () => temp("orca-scratch.") },
    { label: "工作目录", make: () => temp("orca-tree.") },
    { label: "角色目录下面的子目录", make: (role: string) => dirAt(join(role, "sub")) },
    { label: "名字像角色目录的别的目录", make: (role: string) => dirAt(`${role}-copy`) },
    { label: "别处的同名目录", make: (role: string) => dirAt(join(temp("orca-other."), role.slice("/tmp/".length))) },
  ])("删$label：只删它自己，旁边的产出目录不动", async ({ make }) => {
    const neighbour = rolePair();
    const target = make(neighbour.role);
    removed.length = 0;
    expect(await run(target)).toEqual({ ok: true });
    expect(removed).toEqual([target]);
    expect([existsSync(target), existsSync(neighbour.output)]).toEqual([false, true]);
  });

  it("角色目录：两个一起删，旁边别人的不动", async () => {
    const [mine, neighbour] = [rolePair(), rolePair()];
    expect(await run(mine.role)).toEqual({ ok: true });
    expect([mine.role, mine.output, neighbour.role, neighbour.output].map((dir) => existsSync(dir))).toEqual([false, false, true, true]);
  });

  it("产出目录本来就没有：照样算成功", async () => {
    const role = temp("orca-role.");
    expect(await run(role)).toEqual({ ok: true });
    expect(existsSync(role)).toBe(false);
  });
});

describe("产出目录删不掉", () => {
  it("照实报没清完", async () => {
    const { role, output } = rolePair();
    lock(output);
    expect(await run(role)).toMatchObject({ ok: false });
    expect(existsSync(output)).toBe(true);
  });

  it("按单收时登记留着，下次再清就清掉了", async () => {
    const groupId = WorkGroupDocGroupIdSchema.parse("wg-1505-d1e2f3");
    const { role, output } = rolePair();
    lock(output);
    const core = new FakeWorkGroupCore("/srv/work");
    core.writeDocDirect(workGroupRosterDocName(groupId), {
      groupId, projectId: "repo:0123456789abcdef", issueNumber: 1505, issueQueue: [], completedIssues: [],
      leadTerminalId: "m1:t1", configVersion: "a".repeat(64), createdAt: "2026-12-21T00:00:00.000Z",
      members: [], worktrees: [], scratchDirs: [], isolatedSessions: [],
      pendingCleanupDirs: [{ machineCode: "m1", dirPath: role, issueNumber: 1505 }],
    });
    const reap = () => reapMergedIssueResources(
      {
        herdrClient: { ...core.client, execOnMachine: client.execOnMachine }, herdrDispatch: core.dispatch,
        boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m1" },
        logger: createNoopLogger(), nowIso: "2026-12-21T00:00:00.000Z",
      },
      { groupId },
    );
    const pending = () => WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(groupId)).value)
      .pendingCleanupDirs.map((item) => item.dirPath);
    await reap();
    expect(pending()).toEqual([role]);
    for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
    await reap();
    expect(pending()).toEqual([]);
    expect(existsSync(output)).toBe(false);
  });
});
