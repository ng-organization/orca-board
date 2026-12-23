// 验收测试：起会写代码的角色之前，工作目录必须在最新主干上，落后或查不到都不放行（POST /work-groups/{groupId}/spawn）。
// 黑盒：真后台 + 假 herdr-core，只经 HTTP 起角色；git 在临时仓库上真跑。仓库长什么样见 worktree-freshness-test-fixture.ts。
import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import { allSlotRefs, spawn, spawnOk, workerBody } from "./work-groups-855-test-fixture.ts";
import { COULD_NOT_VERIFY, expectBehind, runSuggested, startedCwds, unverifiedProse } from "./worktree-freshness-expect-test-fixture.ts";
import {
  FRESH_BRANCH, ORIGIN_URL, STALE_BRANCH, bootFreshness, cleanupFreshness, createFreshnessTemplate, disposeFreshnessTemplate,
  type FreshnessRig, type FreshnessTemplate, type FreshnessWorld,
} from "./worktree-freshness-test-fixture.ts";

let template: FreshnessTemplate;
beforeAll(() => { template = createFreshnessTemplate(); });
afterAll(() => { disposeFreshnessTemplate(template); });
afterEach(cleanupFreshness);

const SLOT = "resource:box2:simulator";
const QUOTED_REPO = "it's a repo";
const REMOTE_STALE = `origin/${STALE_BRANCH}`;
const worktreePath = (world: FreshnessWorld): string => world.path("wt o'new");

function worktree(world: FreshnessWorld, branch: string, baseRef?: string): Record<string, unknown> {
  const base = { originUrl: ORIGIN_URL, repoPath: world.repoPath, worktreePath: worktreePath(world), branch };
  return { worktree: baseRef === undefined ? base : { ...base, baseRef } };
}

/** 起一个工人，顺带占一个名额；带 worktree 时说明里可以点名工作目录或仓库目录。 */
function start(rig: FreshnessRig, overrides: Readonly<Record<string, unknown>> = {}): Promise<ApiResult> {
  return spawn(rig.server, rig.groupId, workerBody({ slotScopes: [SLOT], ...overrides }));
}

const namedDirs = (world: FreshnessWorld): readonly string[] => [worktreePath(world), world.repoPath];

/** 发一次会被拦的请求，核对本地分支、工作目录都跟之前一样，名额也放掉了。 */
async function refusedLeavingNothing(rig: FreshnessRig, overrides: Readonly<Record<string, unknown>>): Promise<ApiResult> {
  const before = rig.world.snapshot();
  const res = await start(rig, overrides);
  expect(res.status, `must be blocked before launch, got: ${res.text.slice(0, 300)}`).not.toBe(200);
  expect(rig.world.snapshot(), "worktrees and local branches must be untouched").toBe(before);
  expect(existsSync(worktreePath(rig.world)), "no worktree directory may be left").toBe(false);
  expect(await allSlotRefs(rig.server), "the slot must be released").toEqual([]);
  return res;
}

function expectOnTipWith(world: FreshnessWorld, dir: string, ownFile: string): void {
  expect(world.contains(dir, world.commits.tip), "must contain the latest main").toBe(true);
  expect(world.git(dir, "ls-files", ownFile), "own work must survive the rebase").toBe(ownFile);
}

describe("成功标准1：落后的三条路都起不来，报错写清目录、提交数和变基命令，照命令做完再起就能起", () => {
  it("新建分支用旧 baseRef（自己有提交，路径带空格和单引号）：被拒且不留东西；跑完命令、去掉 baseRef 就能起", async () => {
    const rig = await bootFreshness(template, { repoName: QUOTED_REPO });
    const { world } = rig;
    const res = await refusedLeavingNothing(rig, worktree(world, "feat/new", REMOTE_STALE));
    runSuggested(world, expectBehind(rig, res, "new branch", { dirs: namedDirs(world) }).command);
    spawnOk(await start(rig, worktree(world, "feat/new")), "respawn without baseRef");
    expectOnTipWith(world, worktreePath(world), "src/work.txt");
    expect(startedCwds(rig)).toEqual([worktreePath(world)]);
  });

  it("新建分支用旧 baseRef（自己没有多出提交）：报错另说把 baseRef 换成 origin/main，照做就能起", async () => {
    const rig = await bootFreshness(template);
    const { world } = rig;
    const res = await refusedLeavingNothing(rig, worktree(world, "feat/new", world.commits.old));
    const { prose } = expectBehind(rig, res, "old main as baseRef", { dirs: namedDirs(world) });
    const hint = prose.split(/\n|[.;]\s/u).filter((s) => /baseRef/u.test(s) && s.includes("origin/main") && !/behind/iu.test(s));
    expect(hint, `must suggest origin/main as baseRef: ${prose}`).not.toEqual([]);
    spawnOk(await start(rig, worktree(world, "feat/new", "origin/main")), "respawn from origin/main");
  });

  it("接着落后的已有分支（本地还没有这个分支，路径带空格和单引号）：被拒且不留东西；跑完命令、原样再起就能起", async () => {
    const rig = await bootFreshness(template, { repoName: QUOTED_REPO });
    const { world } = rig;
    const request = worktree(world, STALE_BRANCH);
    const res = await refusedLeavingNothing(rig, request);
    runSuggested(world, expectBehind(rig, res, "resume branch", { dirs: namedDirs(world) }).command);
    spawnOk(await start(rig, request), "respawn with the same request");
    expectOnTipWith(world, worktreePath(world), "src/work.txt");
    expect(startedCwds(rig)).toEqual([worktreePath(world)]);
  });

  it("接着落后的已有分支（本地分支停在更早的提交）：拒绝前后本地分支提交号不变；跑完命令、原样再起就能起", async () => {
    const rig = await bootFreshness(template);
    const { world } = rig;
    world.git(world.repoPath, "branch", "--no-track", STALE_BRANCH, world.commits.pretests);
    const request = worktree(world, STALE_BRANCH);
    const res = await refusedLeavingNothing(rig, request);
    runSuggested(world, expectBehind(rig, res, "resume local branch", { dirs: namedDirs(world) }).command);
    spawnOk(await start(rig, request), "respawn with the same request");
    expectOnTipWith(world, worktreePath(world), "src/work.txt");
    expect(startedCwds(rig)).toEqual([worktreePath(world)]);
  });

  it("没传 worktree、终端会落在落后的现成目录（路径带空格和单引号）：被拒且目录原样；跑完命令、原样再起就能起", async () => {
    const rig = await bootFreshness(template);
    const { world } = rig;
    world.landing = world.checkout("dev's dir", STALE_BRANCH, REMOTE_STALE);
    const before = world.snapshot(world.landing);
    const { command } = expectBehind(rig, await start(rig), "landing dir", { dirs: [world.landing] });
    expect(world.snapshot(world.landing), "the refused request must not touch the directory").toBe(before);
    runSuggested(world, command);
    spawnOk(await start(rig), "respawn with the same request");
    expectOnTipWith(world, world.landing, "src/work.txt");
  });
});

it("成功标准1+8：远端主干刚前进、本地还没 fetch 过，也判得出现成目录落后（去掉 git fetch 这条必红）", async () => {
  const rig = await bootFreshness(template, { fetched: false });
  const { world } = rig;
  world.landing = world.checkout("landing", "feat/idle", "origin/main");
  expect(world.git(world.landing, "rev-parse", "origin/main"), "precondition: local origin/main is still the old one").toBe(world.commits.old);
  const before = world.snapshot(world.landing);
  expectBehind(rig, await start(rig), "unfetched landing dir", { dirs: [world.landing] });
  expect(world.snapshot(world.landing)).toBe(before);
  expect(await allSlotRefs(rig.server), "the slot must be released").toEqual([]);
});

describe("成功标准2：不落后的照常能起", () => {
  it("刚好在最新主干上：从 origin/main 新建分支、现成目录停在主干顶端，都能起", async () => {
    const rig = await bootFreshness(template);
    spawnOk(await start(rig, worktree(rig.world, "feat/new", "origin/main")), "new branch from origin/main");
    rig.world.landing = rig.world.checkout("landing", "feat/idle", "origin/main");
    spawnOk(await start(rig, { slotScopes: [] }), "landing dir at main tip");
    expect(startedCwds(rig)).toEqual([worktreePath(rig.world), undefined]);
  });

  it("最新主干上又有自己的提交：接着已有分支、现成目录，都能起", async () => {
    const rig = await bootFreshness(template);
    spawnOk(await start(rig, worktree(rig.world, FRESH_BRANCH)), "resume fresh branch");
    rig.world.landing = rig.world.checkout("landing", FRESH_BRANCH, `origin/${FRESH_BRANCH}`);
    spawnOk(await start(rig, { slotScopes: [] }), "landing dir with own commit");
    expect(startedCwds(rig)).toEqual([worktreePath(rig.world), undefined]);
  });
});

describe("成功标准3：默认分支改名成 trunk（旧 main 还留在远端不再前进），照样判得对", () => {
  for (const localHead of ["missing", "stale"] as const) {
    it(`本地 refs/remotes/origin/HEAD ${localHead === "missing" ? "没有" : "还是改名前的 main"}：按 trunk 判落后，变基后能起`, async () => {
      const rig = await bootFreshness(template, { fetched: false });
      const { world } = rig;
      world.renameDefaultToTrunk();
      world.landing = world.checkout("landing", "feat/idle", "origin/main");
      if (localHead === "missing") world.git(world.landing, "remote", "set-head", "origin", "--delete");
      const res = await start(rig);
      runSuggested(world, expectBehind(rig, res, "renamed default branch", { dirs: [world.landing], defaultBranch: "trunk" }).command);
      spawnOk(await start(rig), "respawn on trunk");
      expect(world.contains(world.landing, world.commits.tip)).toBe(true);
    });
  }
});

describe("成功标准4：查不到就不放行，写 could not verify，不说成 behind", () => {
  it("现成目录：git fetch 失败", async () => {
    const rig = await bootFreshness(template);
    rig.world.landing = rig.world.checkout("landing", "feat/idle", "origin/main");
    rig.world.goOffline();
    expect(unverifiedProse(rig, await start(rig), "fetch failed in landing dir")).toMatch(COULD_NOT_VERIFY);
  });

  it("接着已有分支：git fetch 失败", async () => {
    const rig = await bootFreshness(template);
    rig.world.goOffline();
    expect(unverifiedProse(rig, await refusedLeavingNothing(rig, worktree(rig.world, FRESH_BRANCH)), "fetch failed for worktree")).toMatch(COULD_NOT_VERIFY);
  });

  it("现成目录：git fetch 超时", async () => {
    const rig = await bootFreshness(template);
    rig.world.landing = rig.world.checkout("landing", "feat/idle", "origin/main");
    rig.world.fetchTimesOut = true;
    expect(unverifiedProse(rig, await start(rig), "fetch timed out")).toMatch(COULD_NOT_VERIFY);
  });

  it("新建分支：远端读不到默认分支，本地留着的旧 origin/HEAD 不能顶替", async () => {
    const rig = await bootFreshness(template);
    rig.world.remote("symbolic-ref", "HEAD", "refs/heads/gone");
    const res = await refusedLeavingNothing(rig, worktree(rig.world, "feat/new", "origin/main"));
    expect(unverifiedProse(rig, res, "unreadable default branch")).toMatch(COULD_NOT_VERIFY);
  });

  it("没传 worktree、落点不是 git 仓库：另提示用 worktree 指明目录", async () => {
    const rig = await bootFreshness(template);
    const prose = unverifiedProse(rig, await start(rig), "landing dir is not a repository");
    expect(prose).toMatch(COULD_NOT_VERIFY);
    expect(prose, "must point at the worktree option").toMatch(/\bworktree\b/u);
  });
});

it("成功标准5：目标机器上还没有仓库，克隆后发现 baseRef 落后被拒：克隆留着，不多出工作目录和分支", async () => {
  const rig = await bootFreshness(template, { cloned: false });
  const { world } = rig;
  const res = await start(rig, worktree(world, "feat/new", REMOTE_STALE));
  expectBehind(rig, res, "fresh clone", { dirs: namedDirs(world) });
  expect(existsSync(world.path("repo/.git")), "the shared clone must stay").toBe(true);
  expect(world.snapshot().match(/^(?:worktree|refs\/heads\/\S+)/gmu), "only the main checkout and its branch").toEqual(["worktree", "refs/heads/main"]);
  expect(existsSync(worktreePath(world))).toBe(false);
});

describe("成功标准6：按角色能不能写代码决定查不查", () => {
  async function rigInStaleDir(roles = ""): Promise<FreshnessRig> {
    const rig = await bootFreshness(template, { roles });
    rig.world.landing = rig.world.checkout("landing", STALE_BRANCH, REMOTE_STALE);
    return rig;
  }

  it("只读的审查：落后的现成目录、落后的已有分支都照样能起", async () => {
    const rig = await rigInStaleDir();
    spawnOk(await spawn(rig.server, rig.groupId, { role: "reviewer", name: "rv-landing" }), "reviewer in stale landing dir");
    spawnOk(await spawn(rig.server, rig.groupId, { role: "reviewer", name: "rv-branch", ...worktree(rig.world, STALE_BRANCH) }), "reviewer on stale branch");
    expect(startedCwds(rig)).toEqual([undefined, worktreePath(rig.world)]);
  });

  it("workflowNode 是 judge 的验收：落后的目录里照样能起", async () => {
    const rig = await rigInStaleDir();
    const pretests = { repoPath: rig.world.landing, pretestsCommit: rig.world.commits.pretests, headCommit: REMOTE_STALE };
    spawnOk(await spawn(rig.server, rig.groupId, { role: "verifier", name: "vf-judge", workflowNode: "judge", pretests }), "judge in stale dir");
    expect(startedCwds(rig)).toEqual([undefined]);
  });

  for (const workflowNode of ["write_tests", undefined]) {
    it(`验收${workflowNode === undefined ? "没传 workflowNode" : `的 workflowNode 是 ${workflowNode}`}：落后就被拒`, async () => {
      const rig = await rigInStaleDir();
      const body = { role: "verifier", name: "vf-tests", ...(workflowNode === undefined ? {} : { workflowNode }) };
      const res = await spawn(rig.server, rig.groupId, body);
      expect(expectBehind(rig, res, "verifier writing tests", { dirs: [rig.world.landing] }).command).toContain("rebase");
    });
  }

  it("按 tool_policy 认，不认角色名：配置里把 reviewer 改成 worker 类，落后就被拒", async () => {
    const rig = await rigInStaleDir('[roles.reviewer]\ntool_policy = "worker"\n');
    const res = await start(rig, { role: "reviewer" });
    expect(expectBehind(rig, res, "role with worker policy", { dirs: [rig.world.landing] }).command).toContain("rebase");
  });
});

it("成功标准7：照命令变基以后，带 pretests 起 implement，pretests_unchanged 照样通过", async () => {
  const rig = await bootFreshness(template);
  const { world } = rig;
  const request = {
    ...worktree(world, STALE_BRANCH), workflowNode: "implement",
    pretests: { repoPath: world.repoPath, pretestsCommit: world.commits.pretests, headCommit: REMOTE_STALE },
  };
  runSuggested(world, expectBehind(rig, await start(rig, request), "implement", { dirs: namedDirs(world) }).command);
  world.git(world.repoPath, "fetch", "-q", "origin");
  spawnOk(await start(rig, request), "implement after rebase");
  expectOnTipWith(world, worktreePath(world), "tests/accept.test.txt");
  expect(startedCwds(rig)).toEqual([worktreePath(world)]);
});
