/**
 * 放过公开路径以后照样要拦的：路径不是从远端主干来的、带着密钥或私人词、读不全历史。
 * 原话、路径、仓库、假密钥、私人词全是现造的。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scanLines } from "../index.ts";
import { findGitleaksBin } from "../testing/bundled-rules-test-fixture.ts";
import {
  ALL_BLOCKED,
  cloneRepo,
  commitPaths,
  createRepo,
  createWorld,
  hitsWithoutPublicMain,
  judge,
  ownerSaid,
  pushBranch,
  removePaths,
  type Repo,
  type Verdicts,
  type World,
} from "../testing/public-main-paths-test-fixture.ts";

function inDir(name: string): string {
  return `packages/relay-station/src/inbound-queue/retry-policy/dead-letter/${name}.ts`;
}

const PUBLIC = inDir("backoff-window-handler-for-poison-message-replay-budget-guard");
const LOCAL_BRANCH = inDir("shadow-ledger-exporter-for-quarantined-envelope-audit-trail-dump");
const UNPUSHED = inDir("canary-drain-switch-for-regional-failover-rehearsal-window-report");
const STAGED = inDir("sandbox-credit-meter-for-tenant-burst-allowance-rollover-view");
const REMOTE_BRANCH = inDir("preview-shard-rebalancer-for-cold-storage-compaction-queue-probe");
const OTHER_REMOTE = inDir("private-margin-forecast-for-reserved-capacity-renewal-terms-sheet");
const EARLY = inDir("first-generation-envelope-router-with-sticky-partition-fallback-table");

let world: World;
let repo: Repo;

beforeAll(() => {
  world = createWorld();
  repo = createRepo(world, "shared");
  const { repoDir } = repo;
  commitPaths(world, repoDir, [PUBLIC]);
  pushBranch(world, repoDir);
  world.git(repoDir, ["checkout", "-q", "-b", "local-only"]);
  commitPaths(world, repoDir, [LOCAL_BRANCH]);
  world.git(repoDir, ["checkout", "-q", "-b", "preview", "main"]);
  commitPaths(world, repoDir, [REMOTE_BRANCH]);
  pushBranch(world, repoDir, "preview");
  world.git(repoDir, ["checkout", "-q", "-b", "other", "main"]);
  commitPaths(world, repoDir, [OTHER_REMOTE]);
  const other = createRepo(world, "other-remote");
  world.git(repoDir, ["remote", "add", "fork", other.remoteDir]);
  world.git(repoDir, ["push", "-q", "fork", "other:main"]);
  world.git(repoDir, ["fetch", "-q", "fork"]);
  world.git(repoDir, ["checkout", "-q", "main"]);
  commitPaths(world, repoDir, [UNPUSHED]);
  mkdirSync(join(repoDir, STAGED, ".."), { recursive: true });
  writeFileSync(join(repoDir, STAGED), "staged\n", "utf8");
  world.git(repoDir, ["add", "--", STAGED]);
});

afterAll(() => {
  world.dispose();
});

async function judgeQuoted(repoDir: string, path: string): Promise<Verdicts> {
  const owner = ownerSaid(world, [path]);
  expect(hitsWithoutPublicMain(owner, path)).toBe(true);
  return judge(world, owner, repoDir, path);
}

/** 一个只推过 PUBLIC 的仓库，给要动手脚的用例单独用。 */
function publishedRepo(name: string): Repo {
  const made = createRepo(world, name);
  commitPaths(world, made.repoDir, [PUBLIC]);
  pushBranch(world, made.repoDir);
  return made;
}

describe("第 3 条：没上远端主干的文件名", () => {
  it.each([
    ["只在本地分支", LOCAL_BRANCH],
    ["本地 main 上提交了没推", UNPUSHED],
    ["只暂存没提交", STAGED],
    ["远端的别的分支", REMOTE_BRANCH],
    ["另一个远端的 main", OTHER_REMOTE],
  ])("照拦：%s", async (label, path) => {
    expect(await judgeQuoted(repo.repoDir, path), label).toEqual(ALL_BLOCKED);
  });

  it.each([
    ["改过的记录里现在有这个文件", false],
    ["改过的记录只在历史里有过这个文件", true],
  ])("本地自己改过的远端记录不算数：%s", async (label, removedAgain) => {
    const tampered = publishedRepo(`tampered-${String(removedAgain)}`);
    commitPaths(world, tampered.repoDir, [LOCAL_BRANCH]);
    if (removedAgain) removePaths(world, tampered.repoDir, [LOCAL_BRANCH]);
    world.git(tampered.repoDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    expect(await judgeQuoted(tampered.repoDir, LOCAL_BRANCH), label).toEqual(ALL_BLOCKED);
  });

  it("用 git replace 在本地把主干提交换掉，换进来的文件名照拦", async () => {
    const replaced = publishedRepo("replaced");
    const published = world.git(replaced.repoDir, ["rev-parse", "HEAD"]);
    world.git(replaced.repoDir, ["checkout", "-q", "--orphan", "forged"]);
    const forged = commitPaths(world, replaced.repoDir, [LOCAL_BRANCH]);
    world.git(replaced.repoDir, ["checkout", "-q", "main"]);
    world.git(replaced.repoDir, ["replace", published, forged]);

    expect(await judgeQuoted(replaced.repoDir, LOCAL_BRANCH)).toEqual(ALL_BLOCKED);
  });

  it("一个仓库主干上的路径，不会经由同一个缓存在另一个仓库里放过", async () => {
    const first = publishedRepo("cache-first");
    const second = createRepo(world, "cache-second");
    commitPaths(world, second.repoDir, ["notes/unrelated.txt"]);
    pushBranch(world, second.repoDir);
    const owner = ownerSaid(world, [PUBLIC]);
    await judge(world, owner, first.repoDir, PUBLIC);

    expect(await judge(world, owner, second.repoDir, PUBLIC)).toEqual(ALL_BLOCKED);
  });

  it("远端主干改写历史抹掉的文件名，缓存里记过也照拦", async () => {
    const rewritten = publishedRepo("rewritten");
    const kept = world.git(rewritten.repoDir, ["rev-parse", "HEAD"]);
    commitPaths(world, rewritten.repoDir, [LOCAL_BRANCH]);
    pushBranch(world, rewritten.repoDir);
    const owner = ownerSaid(world, [LOCAL_BRANCH]);
    await judge(world, owner, rewritten.repoDir, LOCAL_BRANCH);

    world.git(rewritten.repoDir, ["reset", "-q", "--hard", kept]);
    commitPaths(world, rewritten.repoDir, ["notes/unrelated.txt"]);
    world.git(rewritten.repoDir, ["push", "-q", "--force", "origin", "main"]);
    const fresh = cloneRepo(world, rewritten, "rewritten-clone");

    expect(await judge(world, owner, fresh, LOCAL_BRANCH)).toEqual(ALL_BLOCKED);
  });
});

describe("第 3 条：主干以远端当场答的为准，本机记的那份不认", () => {
  it("远端主干改写了历史、本机记录还停在旧处：抹掉的文件名照拦", async () => {
    const stale = publishedRepo("stale");
    const kept = world.git(stale.repoDir, ["rev-parse", "HEAD"]);
    commitPaths(world, stale.repoDir, [LOCAL_BRANCH]);
    pushBranch(world, stale.repoDir);
    const rewriter = cloneRepo(world, stale, "stale-rewriter");
    world.git(rewriter, ["reset", "-q", "--hard", kept]);
    commitPaths(world, rewriter, ["notes/unrelated.txt"]);
    world.git(rewriter, ["push", "-q", "--force", "origin", "main"]);

    expect(await judgeQuoted(stale.repoDir, LOCAL_BRANCH)).toEqual(ALL_BLOCKED);
  });

  it("本机记录被指到远端别的分支上的提交：那个分支的文件名照拦", async () => {
    const rerouted = publishedRepo("rerouted");
    world.git(rerouted.repoDir, ["checkout", "-q", "-b", "preview"]);
    commitPaths(world, rerouted.repoDir, [REMOTE_BRANCH]);
    pushBranch(world, rerouted.repoDir, "preview");
    world.git(rerouted.repoDir, ["update-ref", "refs/remotes/origin/main", "preview"]);

    expect(await judgeQuoted(rerouted.repoDir, REMOTE_BRANCH)).toEqual(ALL_BLOCKED);
  });
});

describe("第 6 条：路径里带着密钥或私人词", () => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const fakeKey = `ghp_${Array.from(Array(36).keys(), (i) => alphabet.charAt((i * 23 + 7) % alphabet.length)).join("")}`;

  it.each([
    ["密钥", `notes/export-${fakeKey}/summary.txt`, "secret"],
    ["私人词", "notes/quillfeather-rollout/summary.txt", "private_word"],
  ])("公开主干上的路径带着%s，照样查出来", async (label, path, category) => {
    const carrying = createRepo(world, `carrying-${category}`);
    commitPaths(world, carrying.repoDir, [path]);
    pushBranch(world, carrying.repoDir);
    const privateConfigPath = join(world.root, `private-${category}.toml`);
    writeFileSync(privateConfigPath, "[[rules]]\nid = \"fixture-word\"\nregex = '''quillfeather'''\n", "utf8");

    const result = await scanLines({
      lines: [{ location: "body line 1", text: `- ${path}` }],
      env: world.env,
      gitleaksBin: await findGitleaksBin(),
      privateConfigPath,
    });

    expect(result, label).toMatchObject({ kind: "leaks", findings: [expect.objectContaining({ category })] });
  });
});

// 读不全历史时拦下或报错都行（替身两种都不让发），就是不许放过。
describe("第 7 条：读历史出错、历史不全、缓存坏了、远端问不到", () => {
  /** 主干上两个提交。 */
  function twoCommitRepo(name: string): { readonly made: Repo; readonly first: string } {
    const made = createRepo(world, name);
    const first = commitPaths(world, made.repoDir, ["notes/first.txt"]);
    commitPaths(world, made.repoDir, [PUBLIC]);
    pushBranch(world, made.repoDir);
    return { made, first };
  }

  // 坏在历史中间：git 先吐出一部分文件名才报错。不看退出码、拿半截清单就放的做法会在这里放过。
  it("历史读到一半出错：已经读到的文件名也不放", async () => {
    const made = createRepo(world, "broken-history");
    const { repoDir } = made;
    commitPaths(world, repoDir, [EARLY]);
    const broken = commitPaths(world, repoDir, ["notes/second.txt"]);
    commitPaths(world, repoDir, ["notes/third.txt"]);
    commitPaths(world, repoDir, [PUBLIC]);
    pushBranch(world, repoDir);
    const tree = world.git(repoDir, ["rev-parse", `${broken}^{tree}`]);
    rmSync(join(repoDir, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    const log = spawnSync(world.realGit, ["log", "--name-only", "origin/main"], { cwd: repoDir, env: world.env, encoding: "utf8" });
    expect([log.status === 0, log.stdout.includes(PUBLIC)]).toEqual([false, true]);

    // 按新到旧读会先读到 PUBLIC，按旧到新读会先读到 EARLY，两条都查。
    const verdicts = [await judgeQuoted(repoDir, PUBLIC), await judgeQuoted(repoDir, EARLY)];

    expect(verdicts.flatMap((each): unknown[] => Object.values(each))).not.toContain("passed");
  });

  it("浅克隆", async () => {
    const { made } = twoCommitRepo("for-shallow");
    const shallow = cloneRepo(world, made, "shallow-clone", ["--depth", "1"]);
    expect(world.git(shallow, ["rev-parse", "--is-shallow-repository"])).toBe("true");

    expect(Object.values(await judgeQuoted(shallow, PUBLIC))).not.toContain("passed");
  });

  it("远端问不到（本地的远端记录还在）", async () => {
    const offline = publishedRepo("offline");
    rmSync(offline.remoteDir, { recursive: true, force: true });

    expect(Object.values(await judgeQuoted(offline.repoDir, PUBLIC))).not.toContain("passed");
  });

  it("缓存文件的位置被一个目录占住", async () => {
    const owner = ownerSaid(world, [PUBLIC]);
    mkdirSync(join(owner.cacheDir, "public-main.sqlite"), { recursive: true });

    const verdicts = await judge(world, owner, repo.repoDir, PUBLIC);

    expect(Object.values(verdicts)).not.toContain("passed");
  });

  it("缓存内容是乱码时，主干上没有的文件名照拦", async () => {
    const owner = ownerSaid(world, [UNPUSHED]);
    mkdirSync(owner.cacheDir, { recursive: true });
    writeFileSync(join(owner.cacheDir, "public-main.sqlite"), "not-a-sqlite-db", "utf8");

    const verdicts = await judge(world, owner, repo.repoDir, UNPUSHED);

    expect(Object.values(verdicts)).not.toContain("passed");
  });
});
