// #1379 审查补的两种：登记的验收临时目录是符号链接；登记的工作目录正好在验收临时目录里。
// 真 git 仓库；按单走真后台，解散直接叫工作组服务。夹具见 work-groups-reap-current-branch-test-fixture.ts。
import { execFileSync } from "node:child_process";
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LEAD, SETTLE, okJson, runCleanups } from "./work-groups-805-test-fixture.ts";
import { disbandInMemory, openMemoryScene, openScene } from "./work-groups-reap-current-branch-test-fixture.ts";
import type { ReapWorld } from "./work-groups-reap-git-test-fixture.ts";
import { FIRST, leadDoneFirst, rosterLists, seedRoster, worktreeRecord } from "./work-groups-reap-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

afterEach(runCleanups);

const DONE = "feat/101-done";

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", args, { cwd, env: isolatedGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** 真目录里嵌一个游离、有没推提交的工作目录，登记用的是指向真目录的链接。 */
function linkedScratch(world: ReapWorld): { readonly link: string; readonly tree: string; readonly head: string } {
  const tree = world.addNestedWorktree(world.makeDir("scratch-real"));
  writeFileSync(join(tree, "FINDINGS.md"), "only in this scratch directory\n", "utf8");
  git(tree, "add", "-A");
  git(tree, "commit", "-q", "-m", "test: never pushed");
  const link = join(world.root, "scratch-link");
  symlinkSync(join(world.root, "scratch-real"), link);
  return { link, tree, head: git(tree, "rev-parse", "HEAD") };
}

/** 登记这些，由负责人报 done 触发按单回收，等排在最后的对照收掉。 */
async function collectScratch(scene: Awaited<ReturnType<typeof openScene>>, scratch: string, worktrees: readonly unknown[]): Promise<void> {
  const { rh, groupId, server } = scene;
  const control = rh.world.makeDir("scratch-control");
  const scratchDirs = [scratch, control].map((path) => ({ machineCode: "m1", path, repoPath: rh.world.repoPath, issueNumber: FIRST }));
  seedRoster(rh, groupId, { worktrees, scratchDirs });
  okJson(await leadDoneFirst(server, rh, groupId, DONE), "lead done #101");
  await vi.waitFor(() => {
    expect(existsSync(control), "对照照常收").toBe(false);
    expect(rosterLists(rh, groupId).scratchPaths).toEqual([scratch]);
  }, SETTLE);
}

describe("登记的验收临时目录是符号链接，里面有游离又没推的提交", () => {
  it("按单回收：目录和提交都在，告诉负责人", async () => {
    const scene = await openScene([{ branch: DONE, kind: "merged" }]);
    const { link, tree, head } = linkedScratch(scene.rh.world);
    await collectScratch(scene, link, []);
    expect(existsSync(tree), "没推的提交所在的目录要在").toBe(true);
    expect(git(tree, "rev-parse", "HEAD")).toBe(head);
    await vi.waitFor(() => { expect(scene.rh.core.sendsTo(LEAD).filter((send) => send.text.includes(link) && send.text.includes(head.slice(0, 7)))).toHaveLength(1); }, SETTLE);
  });

  it("解散不带 force：目录和提交都在，返回值写明；带 force：先记一条带提交号的 warn", async () => {
    const scene = await openMemoryScene([]);
    const { link, tree, head } = linkedScratch(scene.rh.world);
    const { answer } = await disbandInMemory(scene, { force: false, scratchDirs: [link] });
    expect(existsSync(tree), "没推的提交所在的目录要在").toBe(true);
    expect(git(tree, "rev-parse", "HEAD")).toBe(head);
    expect(answer).toContain('"status":"unpushed_preserved"');

    const { warns } = await disbandInMemory(scene, { force: true, scratchDirs: [link] });
    expect(existsSync(tree), "force 照旧删").toBe(false);
    expect(warns.filter(({ text, present }) => present.includes(link) && text.includes(link) && text.includes(head))).not.toEqual([]);
  });
});

describe("登记的工作目录在同组的验收临时目录里，因为有没提交的改动没收", () => {
  it("按单回收：临时目录那一步也不许删它", async () => {
    const scene = await openScene([{ branch: DONE, kind: "merged" }]);
    const { world } = scene.rh;
    world.makeDirty(DONE);
    await collectScratch(scene, join(world.root, "wt"), [worktreeRecord(scene.rh, DONE, FIRST)]);
    expect(existsSync(join(world.worktreePath(DONE), "UNCOMMITTED.md")), "没提交的改动要在").toBe(true);
    expect(rosterLists(scene.rh, scene.groupId).worktreeBranches).toEqual([DONE]);
  });

  it("解散：不带 force 两样都留，返回值写明；工作目录收掉了的，临时目录照常收", async () => {
    const scene = await openMemoryScene([{ branch: DONE, kind: "merged" }]);
    const { world } = scene.rh;
    const scratch = join(world.root, "wt");
    world.makeDirty(DONE);
    const kept = await disbandInMemory(scene, { force: false, branches: [DONE], scratchDirs: [scratch] });
    expect(existsSync(join(world.worktreePath(DONE), "UNCOMMITTED.md")), "没提交的改动要在").toBe(true);
    expect(kept.answer).toContain('"status":"dirty_preserved"');
    expect(kept.answer).toContain('"status":"registered_inside_preserved"');

    git(world.worktreePath(DONE), "clean", "-fdq");
    await disbandInMemory(scene, { force: false, branches: [DONE], scratchDirs: [scratch] });
    expect(existsSync(scratch), "里面没有登记的工作目录了，照常收").toBe(false);
  });
});
