// 验收测试：#1227 标准 3、4（时间与各种不许动的情形）——没登记的孤儿工作目录。
// 每条都带一个「该收」的孤儿作参照：没有回收功能时它一直在，用例就是红的。
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  GAP_SECONDS, SOON, addDetachedWorktree, bootOrphanGroup, createOrphanHarness, inWt, patchRoster, patrolOnce, patrolPastGap,
  runGit, startOtherGroup, type OrphanHarness,
} from "./work-groups-gc-orphans-test-fixture.ts";
import { appendRoster } from "./work-groups-gc-sweep-test-fixture.ts";
import type { BranchSpec } from "./work-groups-reap-git-test-fixture.ts";
import { FIRST, SECOND, expectWorktreeKept, worktreeRecord } from "./work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

/** 登记着的、没合入的工作目录：它的上一级 wt/ 就是受管根目录。 */
const ANCHOR = "feat/101-anchor";
const ORPHAN = "feat/90-orphan";
const FRESH = "feat/91-fresh";
const OPEN = "feat/92-open";
const REBASED = "feat/93-rebased";
const anchorAnd = (...specs: readonly BranchSpec[]): readonly BranchSpec[] => [{ branch: ANCHOR, kind: "open" }, ...specs];

async function bootAnchored(h: OrphanHarness): ReturnType<typeof bootOrphanGroup> {
  const booted = await bootOrphanGroup(h);
  appendRoster(h.rh, booted.groupId, { worktrees: [worktreeRecord(h.rh, ANCHOR, FIRST)] });
  return booted;
}

async function expectOrphansReaped(h: OrphanHarness, paths: readonly string[]): Promise<void> {
  await vi.waitFor(() => {
    expect(paths.filter((path) => existsSync(path)), "满间隔的孤儿工作目录应被删掉").toEqual([]);
    const listed = h.rh.world.worktreeList();
    expect(paths.filter((path) => listed.includes(`${path}\n`)), "它们的 git 登记应已摘掉").toEqual([]);
  }, SOON);
}

/** `paths` 里被动过的：目录没了，或 git 登记没了。 */
function disturbed(h: OrphanHarness, paths: readonly string[]): readonly string[] {
  const listed = h.rh.world.worktreeList();
  return paths.filter((path) => !existsSync(join(path, ".git")) || !listed.includes(`${path}\n`));
}

describe("巡检收孤儿工作目录", () => {
  it("标准3：干净、已在默认分支里、没登记的工作目录（含 detached HEAD），没满间隔不动，满了就摘登记并删目录，分支留着", async () => {
    const h = await createOrphanHarness(anchorAnd({ branch: ORPHAN, kind: "merged" }, { branch: FRESH, kind: "fresh" }));
    const { world } = h.rh;
    const { server, groupId } = await bootAnchored(h);
    const orphans = [world.worktreePath(ORPHAN), world.worktreePath(FRESH), addDetachedWorktree(world.repoPath, inWt(h.rh, "detached"), "origin/main~1")];

    await patrolOnce(server);
    h.advanceSeconds(GAP_SECONDS - 1);
    await patrolOnce(server);
    expect(disturbed(h, orphans), "没满间隔不许收").toEqual([]);
    h.advanceSeconds(2);
    await patrolOnce(server);

    await expectOrphansReaped(h, orphans);
    expect([ORPHAN, FRESH].filter((branch) => !world.branchExists(branch)), "只删工作目录，不删分支").toEqual([]);
    expectWorktreeKept(h.rh, groupId, ANCHOR, "登记着的工作目录");
  });

  it("标准4：刚出现还没满间隔的不动；中间登记过又撤掉的，从撤掉以后重新计时", async () => {
    const h = await createOrphanHarness(anchorAnd({ branch: ORPHAN, kind: "merged" }, { branch: FRESH, kind: "fresh" }));
    const { world } = h.rh;
    const { server, groupId } = await bootAnchored(h);
    const [old, registered] = [world.worktreePath(ORPHAN), world.worktreePath(FRESH)];
    const anchor = worktreeRecord(h.rh, ANCHOR, FIRST);

    await patrolOnce(server);
    h.advanceSeconds(GAP_SECONDS / 2);
    const late = addDetachedWorktree(world.repoPath, inWt(h.rh, "late"), "origin/main");
    patchRoster(h.rh, groupId, { worktrees: [anchor, worktreeRecord(h.rh, FRESH, SECOND)] });
    await patrolOnce(server);
    patchRoster(h.rh, groupId, { worktrees: [anchor] });
    h.advanceSeconds(GAP_SECONDS / 2 + 1);
    await patrolOnce(server);

    await expectOrphansReaped(h, [old]);
    expect(disturbed(h, [late, registered]), "刚出现的、计时作废的都还没满间隔").toEqual([]);
    h.advanceSeconds(GAP_SECONDS + 1);
    await patrolOnce(server);
    await expectOrphansReaped(h, [late, registered]);
  });

  it("标准4：有未提交改动、有主干上没有的提交的都不动", async () => {
    const h = await createOrphanHarness(anchorAnd({ branch: ORPHAN, kind: "merged" }, { branch: OPEN, kind: "open" }, { branch: REBASED, kind: "rebased" }));
    const { world } = h.rh;
    const { server } = await bootAnchored(h);
    const detached = (name: string): string => addDetachedWorktree(world.repoPath, inWt(h.rh, name), "origin/main");
    const [untracked, modified, ahead] = [detached("untracked"), detached("modified"), detached("ahead")];
    writeFileSync(join(untracked, "draft.md"), "draft\n", "utf8");
    writeFileSync(join(modified, "README.md"), "# changed\n", "utf8");
    runGit(ahead, "commit", "-q", "--allow-empty", "-m", "wip: only here");

    await patrolPastGap(h, server);

    await expectOrphansReaped(h, [world.worktreePath(ORPHAN)]);
    expect(disturbed(h, [untracked, modified]), "有未提交改动").toEqual([]);
    expect(disturbed(h, [ahead, world.worktreePath(OPEN), world.worktreePath(REBASED)]), "有主干上没有的提交").toEqual([]);
  });

  it("标准4：有活终端在里面的、git worktree lock 锁住的都不动", async () => {
    const h = await createOrphanHarness(anchorAnd({ branch: ORPHAN, kind: "merged" }));
    const { world, core } = h.rh;
    const { server } = await bootAnchored(h);
    const [busy, locked] = [inWt(h.rh, "busy"), inWt(h.rh, "locked")];
    for (const path of [busy, locked]) addDetachedWorktree(world.repoPath, path, "origin/main");
    await core.addTerminal("m1:t9", {}, join(busy, "src"));
    runGit(world.repoPath, "worktree", "lock", locked);

    await patrolPastGap(h, server);

    await expectOrphansReaped(h, [world.worktreePath(ORPHAN)]);
    expect(disturbed(h, [busy]), "有活终端在里面").toEqual([]);
    expect(disturbed(h, [locked]), "git worktree lock 锁住的").toEqual([]);
  });

  it("标准4：主仓库自己、登记在别的组里的、经符号链接登记的、在验收临时目录里面的都不动", async () => {
    const h = await createOrphanHarness(anchorAnd({ branch: ORPHAN, kind: "merged" }, { branch: FRESH, kind: "fresh" }));
    const { world } = h.rh;
    const { server, groupId } = await bootAnchored(h);
    const otherGroup = await startOtherGroup(server, h.rh, "m1:t2", 201);
    const record = (worktreePath: string, branch: string) => ({ machineCode: "m1", branch, repoPath: world.repoPath, worktreePath, issueNumber: 201 });
    // 登记的路径经过符号链接，git 列出来的是真实路径。
    symlinkSync(join(world.root, "wt"), join(world.root, "wt-link"));
    const viaLink = addDetachedWorktree(world.repoPath, inWt(h.rh, "via-link"), "origin/main");
    // 直接放在 git/ 下，让主仓库的上一级也成为受管根目录。
    const besideRepo = addDetachedWorktree(world.repoPath, join(world.root, "beside-repo"), "origin/main");
    const scratch = world.makeDir("wt/scratch-101");
    const nested = world.addNestedWorktree(scratch);
    appendRoster(h.rh, groupId, { scratchDirs: [{ machineCode: "m1", path: scratch, repoPath: world.repoPath, issueNumber: FIRST }] });
    appendRoster(h.rh, otherGroup, {
      worktrees: [worktreeRecord(h.rh, FRESH, 201), record(join(world.root, "wt-link", "via-link"), "feat/via-link"), record(besideRepo, "feat/beside-repo")],
    });

    await patrolPastGap(h, server);

    await expectOrphansReaped(h, [world.worktreePath(ORPHAN)]);
    expect(existsSync(join(world.repoPath, ".git", "HEAD")), "主仓库不许动").toBe(true);
    expect(disturbed(h, [world.worktreePath(FRESH), besideRepo]), "登记在别的组里").toEqual([]);
    expect(disturbed(h, [viaLink]), "登记的是经过符号链接的同一个目录").toEqual([]);
    expect(disturbed(h, [nested]), "在某个组的 scratchDirs 里面").toEqual([]);
  });
});
