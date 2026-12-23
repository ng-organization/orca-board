// 真跑 git：判落后用的引用是不是最新的，报错里的命令照做会不会盖掉别人的提交。仓库底子用 #1199 的验收夹具。
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSpawnHarness } from "../testing/work-groups-855-test-fixture.ts";
import {
  BEHIND, FreshnessWorld, STALE_BRANCH, cleanupFreshness, createFreshnessTemplate, disposeFreshnessTemplate, type FreshnessTemplate,
} from "../testing/worktree-freshness-test-fixture.ts";
import { checkFreshness, type FreshnessDeps, type FreshnessResult, type FreshnessTarget } from "./work-group-freshness.ts";

const FRESH = "feat/fresh";
const CONFLICT_FILE = "src/work.txt";
const REMOTE_REF = `refs/heads/${STALE_BRANCH}`;

let template: FreshnessTemplate;
beforeAll(() => { template = createFreshnessTemplate(); });
afterAll(() => { disposeFreshnessTemplate(template); });
afterEach(cleanupFreshness);

interface Rig {
  readonly world: FreshnessWorld;
  readonly check: (target: FreshnessTarget) => Promise<FreshnessResult>;
  readonly commandFor: (target: FreshnessTarget) => Promise<string>;
}

async function boot(): Promise<Rig> {
  const h = await createSpawnHarness();
  const world = new FreshnessWorld(template, join(h.root, "freshness"), { repoName: "it's a repo" });
  const deps: FreshnessDeps = { client: world.wrapClient(h.spawn.client) };
  const check = (target: FreshnessTarget): Promise<FreshnessResult> => checkFreshness(deps, "box2", target);
  const commandFor = async (target: FreshnessTarget): Promise<string> => {
    const result = await check(target);
    expect(result.state, JSON.stringify(result)).toBe("behind");
    return result.state === "behind" ? result.message.split("\n").find((line) => line.startsWith("git ")) ?? "" : "";
  };
  return { world, check, commandFor };
}

const place = (world: FreshnessWorld, branch: string) => ({ repoPath: world.repoPath, worktreePath: world.path("wt o'new"), branch });

function commitAndPush(world: FreshnessWorld, dir: string, file: string, branch: string): string {
  writeFileSync(join(dir, file), `someone else's ${file}\n`, "utf8");
  world.git(dir, "add", file);
  world.git(dir, "commit", "-q", "-m", `chore: ${file}`);
  world.git(dir, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  return world.git(dir, "rev-parse", "HEAD");
}

/** 让主干也改到同一个文件，变基必定停在冲突上。 */
function makeConflict(world: FreshnessWorld): void {
  commitAndPush(world, world.checkout("main-dev", "dev", "origin/main"), CONFLICT_FILE, "main");
}

function resolveConflict(world: FreshnessWorld, dir: string): void {
  writeFileSync(join(dir, CONFLICT_FILE), "resolved\n", "utf8");
  world.git(dir, "add", CONFLICT_FILE);
  world.git(dir, "-c", "core.editor=true", "rebase", "--continue");
}

describe("要比的分支先拉到最新", () => {
  it("本地记录还在最新主干上、远端分支已被推成落后的：接着做、拿它当 baseRef，都判得出落后", async () => {
    const { world, check } = await boot();
    world.remote("update-ref", `refs/heads/${FRESH}`, world.commits.old);
    expect(await check({ kind: "resume_branch", ...place(world, FRESH) })).toMatchObject({ state: "behind", behind: BEHIND });
    world.git(world.repoPath, "update-ref", `refs/remotes/origin/${FRESH}`, world.commits.fresh);
    expect(await check({ kind: "new_branch", baseRef: `origin/${FRESH}`, ...place(world, "feat/new") })).toMatchObject({ state: "behind", behind: BEHIND });
  });

  it("远端已经没有这个分支：查不到，不拿本地旧记录顶替", async () => {
    const { world, check } = await boot();
    world.remote("update-ref", "-d", `refs/heads/${FRESH}`);
    expect((await check({ kind: "resume_branch", ...place(world, FRESH) })).state).toBe("unverified");
  });
});

describe("报错里的命令原样能跑", () => {
  it.each<{ name: string; branch: string; baseRef?: string }>([
    { name: "接着已有分支", branch: STALE_BRANCH },
    { name: "新建分支", branch: "feat/new", baseRef: `origin/${STALE_BRANCH}` },
  ])("$name：没冲突时一次跑通，推回去、收掉临时目录，再查就是最新", async ({ branch, baseRef }) => {
    const { world, check, commandFor } = await boot();
    const at = place(world, branch);
    const command = await commandFor(baseRef === undefined ? { kind: "resume_branch", ...at } : { kind: "new_branch", baseRef, ...at });
    const ran = world.runInShell(command);
    expect(ran.code, ran.output).toBe(0);
    expect(await check({ kind: "resume_branch", ...at })).toEqual({ state: "fresh" });
    expect(world.git(world.repoPath, "rev-parse", branch)).toBe(world.remote("rev-parse", branch));
    expect(existsSync(`${at.worktreePath}.rebase`)).toBe(false);
  });

  it("变基停在冲突时别人推了新提交、底子又拉取过：照「跑剩下的」做，推送被拒，别人的提交还在", async () => {
    const { world, commandFor } = await boot();
    makeConflict(world);
    const at = place(world, STALE_BRANCH);
    const steps = (await commandFor({ kind: "resume_branch", ...at })).split(" && ");
    expect(world.runInShell(steps.join(" && ")).code, "the rebase must stop on the conflict").not.toBe(0);
    const theirs = commitAndPush(world, world.checkout("other-dev", "other", `origin/${STALE_BRANCH}`), "src/theirs.txt", STALE_BRANCH);
    world.git(world.repoPath, "fetch", "-q", "origin");
    resolveConflict(world, `${at.worktreePath}.rebase`);
    const rest = world.runInShell(steps.slice(steps.findIndex((step) => step.includes(" push "))).join(" && "));
    expect(rest.output).toContain("rejected");
    expect(rest.code).not.toBe(0);
    expect(world.remote("rev-parse", REMOTE_REF)).toBe(theirs);
  });
});

it("现成目录变基停在冲突：HEAD 已在新主干上也不放行；放弃以后照旧按落后报，做完以后放行", async () => {
  const { world, check, commandFor } = await boot();
  makeConflict(world);
  const dir = world.checkout("landing", STALE_BRANCH, `origin/${STALE_BRANCH}`);
  const target: FreshnessTarget = { kind: "existing_dir", dir };
  const command = await commandFor(target);
  expect(world.runInShell(command).code).not.toBe(0);
  const stopped = await check(target);
  expect(stopped.state).toBe("unverified");
  expect(stopped.state === "unverified" ? stopped.message : "").toContain("git rebase --continue");
  world.git(dir, "rebase", "--abort");
  expect((await check(target)).state).toBe("behind");
  world.runInShell(command);
  resolveConflict(world, dir);
  expect(await check(target)).toEqual({ state: "fresh" });
});
