// 验收测试：整组解散时，这个组自己建的终端和本地分支一起收。
// - 终端：真后台 + 假 herdr-core，用一条命令直接起组（自动起底座 orca-base 和负责人），经 HTTP 解散，看还剩哪些终端；
// - 分支：真 git 仓库（本地 bare 远端），直接叫工作组服务解散。
import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { call, okJson } from "./work-groups-805-test-fixture.ts";
import { disbandInMemory, gitIn, mergeLocally, openMemoryScene, treeOf } from "./work-groups-reap-current-branch-test-fixture.ts";
import {
  baseRuns, bootLaunch, createLaunchHarness, directOk, launchedNamed, runLaunchCleanups, startDirect, type LaunchHarness,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

afterEach(runLaunchCleanups);

async function liveTerminals(h: LaunchHarness): Promise<readonly string[]> {
  return (await h.launch.client.listTerminals(false)).terminals.map((t) => t.address).sort();
}

describe("标准：组还没干活就解散、干完活再解散，都不留终端", () => {
  it.each([
    { when: "还没干活", worked: false },
    { when: "派过工人干完活", worked: true },
  ])("$when 就解散 → 负责人、工人、底座 orca-base 都没了，别人的终端还在", async ({ worked }) => {
    const h = await createLaunchHarness({ existingLead: true });
    const { server } = await bootLaunch(h);
    const { groupId } = directOk(await startDirect(server, { name: "lead-solo" }), "start");
    if (worked) await h.core.addTerminal("t900", { group: groupId, "orca.role": "worker", "orca.ticket": "1127" });
    expect(await liveTerminals(h), "前提：别人的终端、底座、负责人（和工人）都起来了").toHaveLength(worked ? 4 : 3);

    okJson(await call(server, "POST", `/work-groups/${groupId}/disband`, {}), "disband");

    expect(await liveTerminals(h), "只剩跟这个组无关的那个终端").toEqual(["t1"]);
  });
});

describe("标准：orca-base 是几个组共用的，最后一个组解散才收", () => {
  it("两个组共用一个底座：先解散一个，底座和另一个组的负责人都还在；再解散另一个，底座才收", async () => {
    const h = await createLaunchHarness();
    const { server } = await bootLaunch(h);
    const first = directOk(await startDirect(server, { name: "lead-first" }), "start first");
    const second = directOk(await startDirect(server, { name: "lead-second" }), "start second");
    const base = baseRuns(h).map((run) => run.address);
    expect(base, "前提：共用一个底座").toHaveLength(1);

    okJson(await call(server, "POST", `/work-groups/${first.groupId}/disband`, {}), "disband first");
    expect(await liveTerminals(h), "还有别的组在用").toEqual([...base, launchedNamed(h, "lead-second").address].sort());

    okJson(await call(server, "POST", `/work-groups/${second.groupId}/disband`, {}), "disband second");
    expect(await liveTerminals(h), "最后一个组解散，底座也收").toEqual([]);
  });
});

describe("标准：真 git 仓库里，已合入的分支删掉，没合入的留着", () => {
  it("不带 force：已合入的目录和分支都收掉", async () => {
    const landed = "feat/101-landed";
    const scene = await openMemoryScene([{ branch: landed, kind: "merged" }]);

    await disbandInMemory(scene, { force: false, branches: [landed] });

    expect(treeOf(scene, landed).directory).toBe(false);
    expect(scene.rh.world.branchExists(landed), "内容已合入的本地分支该删").toBe(false);
  });

  it("不带 force：没干过活的空分支算内容已合入，头就是主干顶端的、主干已经往前走了的，目录和分支都收掉", async () => {
    const [level, behind] = ["feat/102-untouched", "feat/102-behind"];
    const scene = await openMemoryScene([{ branch: level, kind: "fresh" }, { branch: behind, kind: "fresh" }]);
    execFileSync("git", ["reset", "-q", "--hard", "origin/main~1"], { cwd: scene.rh.world.worktreePath(behind), env: isolatedGitEnv() });

    await disbandInMemory(scene, { force: false, branches: [level, behind] });

    const left = [level, behind].map((branch) => ({ branch, directory: treeOf(scene, branch).directory, local: scene.rh.world.branchExists(branch) }));
    expect(left, "主干已包含它的头，没有东西可丢").toEqual([{ branch: level, directory: false, local: false }, { branch: behind, directory: false, local: false }]);
  });

  it("带 force：没合入的目录照旧强删，分支和提交留着，返回值点名", async () => {
    const open = "feat/101-open";
    const scene = await openMemoryScene([{ branch: open, kind: "open" }]);

    const { answer } = await disbandInMemory(scene, { force: true, branches: [open] });

    expect(scene.rh.world.branchExists(open), "没合入的分支带 force 也不许删").toBe(true);
    expect(treeOf(scene, open).directory, "force 照旧强删目录").toBe(false);
    expect(answer, "写明哪条分支没删").toContain(open);
  });

  it("没有自己 PR 的分支：提交都变基进了主干的收掉；多一个推过、内容不在主干里的合并提交，目录和分支都留着，返回值点名 (#1957)", async () => {
    const [landed, extra] = ["test/101-pre", "review/101-1"];
    const { core, rh: { world } } = await openMemoryScene([{ branch: landed, kind: "rebased" }, { branch: extra, kind: "rebased" }]);
    const scene = { core, rh: { world: { ...world, prs: [] } } };
    const merge = mergeLocally(scene, extra);
    execFileSync("git", ["fetch", "-q", world.worktreePath(extra), `HEAD:refs/heads/${extra}`], { cwd: join(world.root, "remote.git"), env: isolatedGitEnv() });
    gitIn(scene, extra, "fetch", "-q", "origin");
    expect(gitIn(scene, extra, "rev-parse", `origin/${extra}`), "前提：合并提交推过").toBe(merge);

    const { answer } = await disbandInMemory(scene, { force: false, branches: [landed, extra] });

    expect({ directory: treeOf(scene, landed).directory, local: world.branchExists(landed) }, "内容全在主干里").toEqual({ directory: false, local: false });
    expect({ tree: treeOf(scene, extra), local: world.branchExists(extra) }, "合并提交里的内容主干没有").toEqual({ tree: { directory: true, head: merge }, local: true });
    expect(answer, "写明哪条分支没删").toContain(extra);
  });

  it("内容全在主干里，但里面还有活着的终端：登记的路径或终端的路径走符号链接，目录和分支也都留着 (#1957)", async () => {
    const [empty, terminalLinked, treeLinked] = ["test/101-pre", "review/101-1", "judge/101-1"];
    const { core, rh: { world } } = await openMemoryScene([empty, terminalLinked, treeLinked].map((branch) => ({ branch, kind: "rebased" as const })));
    const link = (name: string, branch: string): string => {
      const path = join(world.root, name);
      symlinkSync(world.worktreePath(branch), path);
      return path;
    };
    const treeLink = link("tree-link", treeLinked);
    await core.addTerminal("m1:t8", {}, link("terminal-link", terminalLinked));
    await core.addTerminal("m1:t9", {}, world.worktreePath(treeLinked));
    const worktreePath = (branch: string): string => (branch === treeLinked ? treeLink : world.worktreePath(branch));

    const { answer } = await disbandInMemory({ core, rh: { world: { ...world, prs: [], worktreePath } } }, { force: false, branches: [empty, terminalLinked, treeLinked] });

    const left = [empty, terminalLinked, treeLinked].filter((branch) => treeOf({ rh: { world } }, branch).directory && world.branchExists(branch));
    expect(left, "没人在里面的收掉，有人在的留着").toEqual([terminalLinked, treeLinked]);
    expect(answer).toContain("a terminal is still running inside");
  });
});
