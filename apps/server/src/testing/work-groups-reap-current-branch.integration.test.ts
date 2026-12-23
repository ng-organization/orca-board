// 验收测试：回收工作目录前核对目录现在的状态——现在的分支就是登记的那条、现在的提交已合入、没有还没推的提交，缺一样就不收。
// 黑盒：真后台 + 假 herdr-core + 真 git 仓库（本地 bare 远端）+ 假 GitHub，只经 HTTP 触发。
// 先看目录还在、里面的提交还在，再看原因写没写明；用例里带一个该收的对照（排在最后），对照收掉了才说明回收真的跑过；没带对照的等后台判完再看。
// 没收的原因：按单和巡检看后台日志、本组收件箱（来源 orca:reap，同一目录同一原因只一条、只叫醒负责人一次），解散看返回值里的 worktrees[]。
// 约定见 work-groups-reap-current-branch-test-fixture.ts。
import { afterEach, describe, expect, it } from "vitest";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  collectByDisband, collectByIssue, collectBySweep, commitIn, disbandAnswer, disbandInMemory, dropRemoteBranch, gitIn, leadWakes, mergeLocally,
  openMemoryScene, openScene, plainWording, publishElsewhere, reapNotices, skipReasons, treeOf, waitForReapNotice, waitForVerdict, type Scene,
} from "./work-groups-reap-current-branch-test-fixture.ts";
import { triggerPatrol } from "./work-groups-gc-sweep-test-fixture.ts";
import type { BranchSpec } from "./work-groups-reap-git-test-fixture.ts";
import { expectWorktreeReaped, rosterLists } from "./work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

const MOVED = "feat/101-moved-on";
const NEXT = "feat/102-next";
const CONTROL = "feat/101-control";
const MOVED_AND_CONTROL = [{ branch: MOVED, kind: "merged" }, { branch: CONTROL, kind: "merged" }] as const;
const GONE = { directory: false, head: null };

/** 登记的分支已合入，同一个目录换到新分支接着做：提交过、没推、里面没人。返回新提交。 */
function moveOn(scene: Scene): string {
  gitIn(scene, MOVED, "switch", "-q", "-c", NEXT);
  return commitIn(scene, MOVED);
}

describe("登记的分支已合入，目录换到新分支、提交过、没推、里面没人 → 不收，写明原因；分支没换、已合入、都推了的照常收", () => {
  it("按单回收：目录和新提交都在，登记还在；收件箱写明目录、登记的分支、现在的分支或提交，叫醒负责人一次，再巡检一轮不多写不多叫", async () => {
    const scene = await openScene(MOVED_AND_CONTROL);
    const head = moveOn(scene);

    await collectByIssue(scene, [MOVED, CONTROL]);

    await expectWorktreeReaped(scene.rh, scene.groupId, CONTROL);
    expect(treeOf(scene, MOVED), "正在做新活的目录和没推的提交都要在").toEqual({ directory: true, head });
    expect(rosterLists(scene.rh, scene.groupId).worktreeBranches, "没收的登记要留着").toEqual([MOVED]);
    expect(skipReasons(scene, MOVED), "没收的原因要写明").not.toEqual([]);
    await waitForReapNotice(scene, MOVED);
    const [notice] = reapNotices(scene, MOVED);
    expect(notice?.summary, "写明登记的分支").toContain(MOVED);
    expect([NEXT, head.slice(0, 7)].some((now) => notice?.summary.includes(now) === true), `写明现在的分支或提交：${String(notice?.summary)}`).toBe(true);
    expect(notice?.kind, "看板拿 done 判整组做没做完").not.toBe("done");

    const judged = skipReasons(scene, MOVED).length;
    await triggerPatrol(scene.server);
    expect(skipReasons(scene, MOVED).length, "前提：巡检又判了一遍，日志照旧记").toBeGreaterThan(judged);
    expect(reapNotices(scene, MOVED), "同一个目录、同一个原因只写一条").toHaveLength(1);
    expect(leadWakes(scene, MOVED), "同一个目录、同一个原因只叫醒一次").toHaveLength(1);
  });

  it("定时巡检：目录和新提交都在，登记还在；日志写了原因，收件箱写一条", async () => {
    const scene = await openScene(MOVED_AND_CONTROL, { sweeping: true });
    const head = moveOn(scene);

    await collectBySweep(scene, [MOVED, CONTROL]);

    await expectWorktreeReaped(scene.rh, scene.groupId, CONTROL);
    expect(treeOf(scene, MOVED), "正在做新活的目录和没推的提交都要在").toEqual({ directory: true, head });
    expect(rosterLists(scene.rh, scene.groupId).worktreeBranches, "没收的登记要留着").toEqual([MOVED]);
    expect(skipReasons(scene, MOVED), "没收的原因要写明").not.toEqual([]);
    await waitForReapNotice(scene, MOVED);
    expect(reapNotices(scene, MOVED), "巡检没收的也要进收件箱，巡检多轮也只一条").toHaveLength(1);
  });

  it("解散整组：目录和新提交都在，返回值说明没收", async () => {
    const scene = await openScene(MOVED_AND_CONTROL);
    const head = moveOn(scene);

    const result = await collectByDisband(scene, [MOVED, CONTROL]);

    expect(treeOf(scene, MOVED), "正在做新活的目录和没推的提交都要在").toEqual({ directory: true, head });
    expect(["removed", "already_absent"], "返回值不能说已经收了").not.toContain(disbandAnswer(scene, result, MOVED).status);
    expect(treeOf(scene, CONTROL), "分支没换、已合入、都推了的照常收").toEqual(GONE);
    expect(disbandAnswer(scene, result, CONTROL).status).toBe("removed");
  });
});

const SWITCHED = "feat/101-switched";
const UNMERGED = "feat/101-unmerged";
const UNPUSHED = "feat/101-unpushed";
const KIND = { [SWITCHED]: "merged", [UNMERGED]: "open", [UNPUSHED]: "rebased" } as const;
/** 三样两两配对：换了分支但停在同一个已合入的提交；推了但没合入；已合入但本地多一个没推的合并提交。 */
const PAIRS = [
  { label: "只换了分支、只差推送", pair: [SWITCHED, UNPUSHED] },
  { label: "只差合入、只换了分支", pair: [UNMERGED, SWITCHED] },
  { label: "只差合入、只差推送", pair: [UNMERGED, UNPUSHED] },
] as const;
/** 解散时只是有没提交的改动，返回值里今天的说法。 */
const ONLY_DIRTY = JSON.stringify({ machineCode: "m1", worktreePath: "", status: "dirty_preserved" });

type MissingOne = keyof typeof KIND;

async function openPair(pair: readonly [MissingOne, MissingOne]) {
  const scene = await openScene(pair.map((branch) => ({ branch, kind: KIND[branch] })));
  if (pair.includes(SWITCHED)) gitIn(scene, SWITCHED, "switch", "-q", "-c", NEXT);
  if (pair.includes(UNPUSHED)) mergeLocally(scene, UNPUSHED);
  return { scene, before: pair.map((branch) => treeOf(scene, branch)) };
}

describe("三样核对各自单独缺一样 → 都不收，写明的是哪一样各不相同", () => {
  it.each(PAIRS)("按单回收：$label，两个目录都在，日志和收件箱里的原因都不相同", async ({ pair }) => {
    const { scene, before } = await openPair(pair);

    await collectByIssue(scene, pair);

    for (const branch of pair) await waitForVerdict(scene, branch);
    expect(pair.map((branch) => treeOf(scene, branch)), pair.join("、")).toEqual(before);
    const reasons = pair.map((branch) => skipReasons(scene, branch).at(-1));
    expect(new Set(reasons).size, `要看得出是哪一样没过：${JSON.stringify(reasons)}`).toBe(pair.length);
    for (const branch of pair) await waitForReapNotice(scene, branch);
    const notices = pair.map((branch) => plainWording(reapNotices(scene, branch).at(-1)?.summary ?? "", scene, [branch, NEXT]));
    expect(new Set(notices).size, `收件箱里也要写明哪一样没过：${JSON.stringify(notices)}`).toBe(pair.length);
  });

  it.each(PAIRS)("解散整组：$label，两个目录都在，返回值里的说法不相同，也不跟「有没提交的改动」混在一起", async ({ pair }) => {
    const { scene, before } = await openPair(pair);

    const result = await collectByDisband(scene, pair);

    expect(pair.map((branch) => treeOf(scene, branch)), pair.join("、")).toEqual(before);
    const wordings = [ONLY_DIRTY, ...pair.map((branch) => disbandAnswer(scene, result, branch).wording)];
    expect(new Set(wordings).size, `要看得出是哪一样没过：${JSON.stringify(wordings)}`).toBe(wordings.length);
  });
});

interface ForceCase {
  readonly label: string;
  readonly kind: BranchSpec["kind"];
  readonly now: string;
  readonly prepare: (scene: Awaited<ReturnType<typeof openMemoryScene>>) => void;
}

describe("没收的原因只报一次", () => {
  it("后台重启后再判还是同一个原因，不重复写、不重复叫醒；原因变了再写一条、再叫一次", async () => {
    const scene = await openScene([{ branch: SWITCHED, kind: "merged" }, { branch: CONTROL, kind: "merged" }]);
    gitIn(scene, SWITCHED, "switch", "-q", "-c", NEXT);
    await collectByIssue(scene, [SWITCHED, CONTROL]);
    await expectWorktreeReaped(scene.rh, scene.groupId, CONTROL);
    expect(treeOf(scene, SWITCHED).directory, "换了分支的目录要在").toBe(true);
    await waitForReapNotice(scene, SWITCHED);

    const server = await scene.restart();
    const judged = skipReasons(scene, SWITCHED).length;
    await triggerPatrol(server);
    expect(skipReasons(scene, SWITCHED).length, "前提：重启后又判了一遍").toBeGreaterThan(judged);
    expect(reapNotices(scene, SWITCHED), "按收件箱里已有的条目认，重启后不重复写").toHaveLength(1);
    expect(leadWakes(scene, SWITCHED), "重启后不重复叫醒").toHaveLength(1);

    gitIn(scene, SWITCHED, "switch", "-q", SWITCHED);
    commitIn(scene, SWITCHED);
    await triggerPatrol(server);
    expect(treeOf(scene, SWITCHED).directory, "换回来但又补了没合入的提交，还是不收").toBe(true);
    expect(reapNotices(scene, SWITCHED), "原因从「换了分支」变成「没合入」，再写一条").toHaveLength(2);
    expect(leadWakes(scene, SWITCHED), "原因变了再叫一次").toHaveLength(2);
  });
});

describe("解散带 force", () => {
  it.each([
    { label: "换到新分支又没推", kind: "merged", now: NEXT, prepare: (scene) => { gitIn(scene, MOVED, "switch", "-q", "-c", NEXT); commitIn(scene, MOVED); } },
    { label: "游离", kind: "merged", now: MOVED, prepare: (scene) => { gitIn(scene, MOVED, "switch", "-q", "--detach"); commitIn(scene, MOVED); } },
    { label: "没合入", kind: "open", now: MOVED, prepare: () => undefined },
    { label: "没推", kind: "rebased", now: MOVED, prepare: (scene) => { mergeLocally(scene, MOVED); } },
  ] satisfies readonly ForceCase[])("$label 的照旧强删，删之前记一条带目录、分支、提交号的 warn", async ({ kind, now, prepare }) => {
    const scene = await openMemoryScene([{ branch: MOVED, kind }]);
    prepare(scene);
    const head = treeOf(scene, MOVED).head ?? "no head";

    const { warns } = await disbandInMemory(scene, { force: true, branches: [MOVED] });

    expect(treeOf(scene, MOVED), "force 照旧强删").toEqual(GONE);
    const path = scene.rh.world.worktreePath(MOVED);
    const wanted = [path, now, head.slice(0, 7)];
    const recorded = warns.filter(({ text, present }) => present.includes(path) && wanted.every((part) => text.includes(part)));
    expect(recorded.length, `删之前要留下目录、分支、提交号：${JSON.stringify(warns)}`).toBeGreaterThan(0);
  });
});

describe("没推的提交怎么算", () => {
  it.each([
    { label: "上游落后于本地", upstream: true },
    { label: "没设上游", upstream: false },
  ])("$label 的不收，写明原因", async ({ label, upstream }) => {
    const scene = await openScene([{ branch: UNPUSHED, kind: "rebased" }]);
    const head = mergeLocally(scene, UNPUSHED);
    if (!upstream) gitIn(scene, UNPUSHED, "branch", "--unset-upstream");

    await collectByIssue(scene, [UNPUSHED]);

    await waitForVerdict(scene, UNPUSHED);
    expect(treeOf(scene, UNPUSHED), label).toEqual({ directory: true, head });
    expect(skipReasons(scene, UNPUSHED), "没收的原因要写明").not.toEqual([]);
  });

  it.each(["merged", "rebased"] as const)("推过、合入（%s）后远端分支已删的照常收", async (kind) => {
    const gone = "feat/101-remote-gone";
    const scene = await openScene([{ branch: gone, kind }]);
    dropRemoteBranch(scene, gone);

    await collectByIssue(scene, [gone]);

    await expectWorktreeReaped(scene.rh, scene.groupId, gone);
    expect(treeOf(scene, gone), "推过、合入了的，远端分支没了也照常收").toEqual(GONE);
  });
});

describe("游离状态", () => {
  it.each([
    { label: "没推过", published: false },
    { label: "推到了别的远端分支上", published: true },
  ])("提交不在主干里（$label）的不收、写明原因；提交已经在主干里的才收", async ({ published }) => {
    const landed = "feat/101-detached-landed";
    const scene = await openScene([{ branch: MOVED, kind: "merged" }, { branch: landed, kind: "merged" }]);
    gitIn(scene, MOVED, "switch", "-q", "--detach");
    const head = commitIn(scene, MOVED);
    if (published) publishElsewhere(scene, MOVED);
    gitIn(scene, landed, "switch", "-q", "--detach");

    await collectByIssue(scene, [MOVED, landed]);

    await expectWorktreeReaped(scene.rh, scene.groupId, landed);
    expect(treeOf(scene, MOVED), "没有本地分支指着、又不在主干里的提交").toEqual({ directory: true, head });
    expect(skipReasons(scene, MOVED), "没收的原因要写明").not.toEqual([]);
  });
});

describe("任何一样查不出来，都当成不能收", () => {
  it.each([
    { label: "报错", fault: "probes_fail" },
    { label: "超时", fault: "probes_time_out" },
  ] as const)("按单回收：问目录现在的分支、提交、推没推时 git $label → 不收，写明原因", async ({ fault }) => {
    const scene = await openScene([{ branch: MOVED, kind: "merged" }], { fault });
    const before = treeOf(scene, MOVED);

    await collectByIssue(scene, [MOVED]);

    await waitForVerdict(scene, MOVED);
    expect(treeOf(scene, MOVED), "查不出来，不许删").toEqual(before);
    expect(skipReasons(scene, MOVED), "没收的原因要写明").not.toEqual([]);
  });

  it("解散整组：合没合入问不到 GitHub → 不收", async () => {
    const scene = await openScene([{ branch: MOVED, kind: "merged" }], { fault: "gh_fails" });
    const before = treeOf(scene, MOVED);

    await collectByDisband(scene, [MOVED]);

    expect(treeOf(scene, MOVED), "查不出来，不许删").toEqual(before);
  });
});
