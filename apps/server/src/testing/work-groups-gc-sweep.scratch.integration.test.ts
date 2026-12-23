// 验收测试：#1227 标准 1、2——周期巡检补收已完结单的验收临时目录。
// 黑盒：真后台 + 假 herdr-core + 真临时 git 仓库，只触发巡检，看磁盘、git 登记、组文档和问过 gh 几次。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import { appendRoster } from "./work-groups-gc-sweep-test-fixture.ts";
import {
  GAP_SECONDS, SOON, bootOrphanGroup, createOrphanHarness, isRemovalOf, patchRoster, patrolOnce, type OrphanHarness,
} from "./work-groups-gc-orphans-test-fixture.ts";
import { FIRST, SECOND, rosterLists, worktreeRecord } from "./work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

const DONE = 90;
const CLOSED = 91;
const BRANCH_MERGED = 92;
const BUSY = 93;
const OPEN = 95;
const UNREADABLE = 96;
const GARBLED = 98;
const MERGED_BRANCH = "feat/92-merged";

function scratchRecord(h: OrphanHarness, path: string, issueNumber?: number): Readonly<Record<string, unknown>> {
  return { machineCode: "m1", path, repoPath: h.rh.world.repoPath, ...(issueNumber !== undefined ? { issueNumber } : {}) };
}

async function expectScratchReaped(h: OrphanHarness, groupId: string, dirs: readonly string[]): Promise<void> {
  await vi.waitFor(() => {
    expect(dirs.filter((dir) => existsSync(dir)), "已完结单的验收临时目录应被巡检删掉").toEqual([]);
    expect(rosterLists(h.rh, groupId).scratchPaths.filter((path) => dirs.includes(path)), "删掉的目录应移出 scratchDirs").toEqual([]);
  }, SOON);
}

describe("巡检补收已完结单的验收临时目录：该收的", () => {
  it("标准1：单在 completedIssues 里、GitHub 上已关闭、或登记的分支已合入，三种都收；先摘嵌套的 git 登记再删目录，并移出 scratchDirs", async () => {
    const h = await createOrphanHarness([{ branch: MERGED_BRANCH, kind: "merged" }]);
    const { world } = h.rh;
    const { server, groupId } = await bootOrphanGroup(h);
    const done = world.makeDir("scratch-90");
    const closed = world.makeDir("scratch-91");
    const merged = world.makeDir("scratch-92");
    const nested = [done, closed, merged].map((dir) => world.addNestedWorktree(dir));
    h.issues.set(DONE, "unreadable").set(CLOSED, "CLOSED").set(BRANCH_MERGED, "OPEN");
    patchRoster(h.rh, groupId, { completedIssues: [DONE] });
    appendRoster(h.rh, groupId, {
      worktrees: [worktreeRecord(h.rh, MERGED_BRANCH, BRANCH_MERGED)],
      scratchDirs: [scratchRecord(h, done, DONE), scratchRecord(h, closed, CLOSED), scratchRecord(h, merged, BRANCH_MERGED)],
    });
    const deletedWhileRegistered: string[] = [];
    h.use((params, next) => {
      const dir = [done, closed, merged].find((path) => params.argv[0] === "rm" && isRemovalOf(params, path));
      if (dir !== undefined && world.worktreeList().includes(`${dir}/`)) deletedWhileRegistered.push(dir);
      return next();
    });

    await patrolOnce(server);

    await expectScratchReaped(h, groupId, [done, closed, merged]);
    expect(nested.filter((path) => world.worktreeList().includes(path)), "嵌套的 git 工作目录登记应已摘掉").toEqual([]);
    expect(deletedWhileRegistered, "删目录时里面的 git 登记应已先摘掉").toEqual([]);
  });
});

describe("巡检补收已完结单的验收临时目录：不许动的", () => {
  it("标准2：正在办的、排队的、有活终端的、没有单号的、还开着的、查不到状态的，一律不动；同一轮里已关闭的那张照收", async () => {
    const h = await createOrphanHarness([]);
    const { world, core } = h.rh;
    const { server, groupId } = await bootOrphanGroup(h);
    const dir = (name: string): string => world.makeDir(`scratch-${name}`);
    const closed = dir("closed");
    const current = dir("current");
    const nested = world.addNestedWorktree(current);
    const busy = dir("busy");
    const kept = [
      scratchRecord(h, current, FIRST), scratchRecord(h, dir("queued"), SECOND), scratchRecord(h, busy, BUSY),
      scratchRecord(h, dir("no-issue")), scratchRecord(h, dir("open"), OPEN),
      scratchRecord(h, dir("unreadable"), UNREADABLE), scratchRecord(h, dir("garbled"), GARBLED),
    ];
    for (const number of [FIRST, SECOND, BUSY, CLOSED]) h.issues.set(number, "CLOSED");
    h.issues.set(OPEN, "OPEN").set(UNREADABLE, "unreadable").set(GARBLED, "garbled");
    await core.addTerminal("m1:t9", {}, busy);
    patchRoster(h.rh, groupId, { completedIssues: [SECOND] });
    appendRoster(h.rh, groupId, { scratchDirs: [...kept, scratchRecord(h, closed, CLOSED)] });

    await patrolOnce(server);
    h.advanceSeconds(GAP_SECONDS + 1);
    await patrolOnce(server);

    await expectScratchReaped(h, groupId, [closed]);
    const keptPaths = kept.map((record) => String(record["path"]));
    expect(keptPaths.filter((path) => !existsSync(path)), "这些目录不许删").toEqual([]);
    expect(rosterLists(h.rh, groupId).scratchPaths, "这些登记要原样留着").toEqual(keptPaths);
    expect(world.worktreeList(), "正在办的单，嵌套的 git 登记也不许摘").toContain(nested);
  });

  it("标准2：查过不能收的，冷却间隔内不再去问 gh；过了间隔再问，单关了就收", async () => {
    const h = await createOrphanHarness([]);
    const { server, groupId } = await bootOrphanGroup(h);
    const open = h.rh.world.makeDir("scratch-open");
    const unreadable = h.rh.world.makeDir("scratch-unreadable");
    h.issues.set(OPEN, "OPEN").set(UNREADABLE, "unreadable");
    appendRoster(h.rh, groupId, { scratchDirs: [scratchRecord(h, open, OPEN), scratchRecord(h, unreadable, UNREADABLE)] });

    await patrolOnce(server);
    await vi.waitFor(() => { expect(h.asks.length, "第一轮应去问单的状态").toBeGreaterThan(0); }, SOON);
    const askedOnce = h.asks.length;
    h.issues.set(OPEN, "CLOSED");
    h.advanceSeconds(GAP_SECONDS / 2);
    await patrolOnce(server);
    expect(h.asks.slice(askedOnce), "冷却间隔内不该再问 gh").toEqual([]);
    expect(existsSync(join(open, "notes.md"))).toBe(true);

    h.advanceSeconds(GAP_SECONDS / 2 + 1);
    await patrolOnce(server);
    await expectScratchReaped(h, groupId, [open]);
    expect(h.asks.length, "过了间隔应再问").toBeGreaterThan(askedOnce);
    expect(existsSync(unreadable), "状态一直查不到的不许删").toBe(true);
  });
});
