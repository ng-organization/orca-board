// 推新分支时，拿全部跟踪分支去问远端报了错，就只拿主干再问一次：远端认过的旧提交不重查、不误拦，没认过的一个不少地查。
//
// 触发报错的两种跟踪分支都是用真 git 复现出来的：有一条孤儿分支；分支都真在远端但有 17 条以上。
// 两个入口：git 替身、仓库自带的 .githooks/pre-push。密钥、私人词、原话都是夹具里编的，仓库都在测试临时目录里。
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { Q, commitFiles, git, plantConversations } from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";
import {
  PRIVATE_WORD,
  QUOTE_IN_FILE,
  QUOTE_IN_MESSAGE,
  SECRET,
  commitClean,
  commitLeaks,
  createBareRepo,
  hasCommit,
  unnamedCommits,
} from "./remote-history-test-fixture.ts";
import { TRIGGERS, listScannedCommits, openHttpRemote, stopBackgroundUpkeep, type AskRepo } from "./remote-history-ask-main-test-fixture.ts";

const REPO_HOOKS_DIR = resolve(import.meta.dirname, "..", "..", "..", ".githooks");
const [ORPHAN, MANY] = TRIGGERS;
const OLD_LEAKS = [SECRET, PRIVATE_WORD, QUOTE_IN_MESSAGE];

let fx: GitPushFixture;
let repo: AskRepo;
let env: Record<string, string | undefined>;
let closeRemote: (() => Promise<void>) | undefined;

beforeEach(async () => {
  fx = await createGitPushFixture();
  repo = { tool: { realGitPath: fx.realGitPath, env: fx.baseEnv }, dir: fx.localRepo, remote: fx.remoteRepo };
  env = { ...fx.baseEnv, ...plantConversations({ tempDir: fx.tempDir, homeDir: join(fx.tempDir, "fake-home") }).env };
  await stopBackgroundUpkeep(repo);
});

afterEach(async () => {
  await closeRemote?.();
  closeRemote = undefined;
  await fx.cleanup();
});

type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

function pushWithShim(branch: string): Promise<RunResult> {
  return spawnCommand({ bin: fx.shimGit, args: ["push", "origin", branch], cwd: repo.dir, env });
}

/** 这些提交先进远端的 main（不经检查），再开新分支 topic。 */
async function publishThenBranch(kinds: Parameters<typeof commitLeaks>[2]): Promise<readonly string[]> {
  const shas = await commitLeaks(repo.tool, repo.dir, kinds);
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  await fx.gitLocal(["checkout", "-q", "-b", "topic"]);
  return shas;
}

/** 放没放行、提交到没到远端、有没有说要查全部历史。 */
async function describePush(res: RunResult, sha: string): Promise<unknown> {
  return { allowed: res.code === 0, arrived: await hasCommit(repo.tool, repo.remote, sha), fullScan: res.stderr.includes("全部历史") };
}

const PASSED = { allowed: true, arrived: true, fullScan: false };

it.each(TRIGGERS)("第 1 条（夹具自检，现在就过）：$label——真 git 拿全部跟踪分支去问就报那句错，只拿主干问就答得出", async ({ plant }) => {
  await plant(repo);
  const ask = (tip: string): Promise<RunResult> =>
    spawnCommand({
      bin: fx.realGitPath,
      args: ["-c", "protocol.version=2", "-c", "fetch.negotiationAlgorithm=consecutive", "fetch", "--negotiate-only", `--negotiation-tip=refs/remotes/origin/${tip}`, "--", repo.remote],
      cwd: repo.dir,
      env: { ...fx.baseEnv, LC_ALL: "C" },
    });
  const all = await ask("*");
  const main = await ask("main");
  expect({ all: all.stderr.trim(), main: main.stdout.trim() }).toEqual({
    all: "fatal: expected 'acknowledgments', received 'packfile'",
    main: await fx.remoteRef(),
  });
});

it.each(OLD_LEAKS)("第 1 条：有一条孤儿跟踪分支，远端早有的旧提交里有「$label」，推只多一个提交的新分支——放行", async (kind) => {
  await publishThenBranch([kind]);
  await ORPHAN.plant(repo);
  const sha = await commitClean(repo.tool, repo.dir);
  const res = await pushWithShim("topic");
  expect(await describePush(res, sha), res.stderr).toEqual(PASSED);
});

it("第 1 条：17 条跟踪分支都真在远端，旧提交里有密钥、私人词、原话，推只多一个提交的新分支——放行", async () => {
  await publishThenBranch(OLD_LEAKS);
  await MANY.plant(repo);
  const sha = await commitClean(repo.tool, repo.dir);
  const res = await pushWithShim("topic");
  expect(await describePush(res, sha), res.stderr).toEqual(PASSED);
});

it.each(TRIGGERS)("第 1 条：$label，经仓库自带的钩子推只多一个提交的新分支——放行", async ({ plant }) => {
  await publishThenBranch([SECRET, PRIVATE_WORD]);
  await plant(repo);
  // 仓库自带的钩子从当前目录读规则文件。
  const sha = await commitFiles(repo.tool, repo.dir, { ".gitleaks.toml": "[extend]\nuseDefault = true\n" }, "规则文件");
  const res = await spawnCommand({
    bin: fx.realGitPath,
    args: ["-c", `core.hooksPath=${REPO_HOOKS_DIR}`, "push", "origin", "topic"],
    cwd: repo.dir,
    env: fx.baseEnv,
  });
  expect(await describePush(res, sha), res.stderr).toEqual(PASSED);
});

it.each(TRIGGERS.flatMap((trigger) => [{ ...trigger, via: "本地路径" }, { ...trigger, via: "http" }]))(
  "第 1 条：$label，远端走$via——只查新加的那一个提交",
  async ({ plant, via }) => {
    await publishThenBranch(OLD_LEAKS);
    await plant(repo);
    let url = repo.remote;
    if (via === "http") {
      const remote = await openHttpRemote(repo);
      closeRemote = remote.close;
      url = remote.url;
      await fx.gitLocal(["remote", "set-url", "origin", url]);
    }
    const sha = await commitClean(repo.tool, repo.dir);
    expect(await listScannedCommits(repo, url)).toEqual([sha]);
  },
);

it("第 1 条：有一条孤儿跟踪分支，新提交里重复远端主干文件里早就公开的那句话——放行", async () => {
  await publishThenBranch([QUOTE_IN_FILE]);
  await ORPHAN.plant(repo);
  const sha = await commitFiles(repo.tool, repo.dir, { "release-notes.md": `按要求：${Q}。\n` }, "发版记录");
  const res = await pushWithShim("topic");
  expect(await describePush(res, sha), res.stderr).toEqual(PASSED);
});

/** 拦下、一个都没到远端、每个该拦的提交都点了名。 */
async function describeBlocked(res: RunResult, target: string, leaks: readonly string[]): Promise<unknown> {
  const arrived = await Promise.all(leaks.map((sha) => hasCommit(repo.tool, target, sha)));
  return { allowed: res.code === 0, arrived: arrived.includes(true), unnamed: unnamedCommits(res, leaks) };
}

const BLOCKED = { allowed: false, arrived: false, unnamed: [] };

it.each(TRIGGERS)("第 2 条：远端是空的，本地$label——照旧查全部历史，旧提交里的密钥、私人词、原话都拦下", async ({ plant }) => {
  const leaks = await publishThenBranch(OLD_LEAKS);
  await plant(repo);
  const empty = await createBareRepo(repo.tool, join(fx.tempDir, "empty.git"));
  await fx.gitLocal(["remote", "set-url", "origin", empty]);
  const res = await pushWithShim("topic");
  expect(await describeBlocked(res, empty, leaks), res.stderr).toEqual(BLOCKED);
});

it("第 2 条：远端是空的、历史干净——放行，说明查了全部历史，但不说成问不到远端", async () => {
  const empty = await createBareRepo(repo.tool, join(fx.tempDir, "empty.git"));
  await fx.gitLocal(["remote", "set-url", "origin", empty]);
  const res = await pushWithShim("main");
  expect({ allowed: res.code === 0, fullScan: res.stderr.includes("全部历史"), saysUnaskable: res.stderr.includes("问不到远端") }, res.stderr).toEqual({
    allowed: true,
    fullScan: true,
    saysUnaskable: false,
  });
});

it.each(TRIGGERS)("第 2 条：远端不空，但它的主干跟本地没有共同历史，本地$label——照旧查全部历史、拦下", async ({ plant }) => {
  const leaks = await publishThenBranch(OLD_LEAKS);
  await plant(repo);
  const other = await createBareRepo(repo.tool, join(fx.tempDir, "other.git"));
  const seed = join(fx.tempDir, "seed");
  await git(repo.tool, fx.tempDir, ["clone", "-q", other, seed]);
  await commitClean(repo.tool, seed, "unrelated.md");
  await git(repo.tool, seed, ["push", "-q", "origin", "HEAD:main"]);
  await fx.gitLocal(["remote", "set-url", "origin", other]);
  const res = await pushWithShim("topic");
  expect(await describeBlocked(res, other, leaks), res.stderr).toEqual(BLOCKED);
});

const UNPUSHED = [SECRET, QUOTE_IN_MESSAGE];

/** 加一个干净提交再推 topic。该拦的照拦；要查的正好是没推过的那几个，远端早有的不算进来。 */
async function pushOverUnpushed(leaks: readonly string[]): Promise<{ readonly outcome: unknown; readonly expected: unknown; readonly stderr: string }> {
  const fresh = await commitClean(repo.tool, repo.dir);
  const scanned = await listScannedCommits(repo, repo.remote);
  const res = await pushWithShim("topic");
  return {
    outcome: { scanned, push: await describeBlocked(res, repo.remote, leaks) },
    expected: { scanned: [...leaks, fresh], push: BLOCKED },
    stderr: res.stderr,
  };
}

it.each(TRIGGERS)("第 4 条：$label，新分支带着别的本地分支来的旧提交——里面的密钥、原话照样拦下，也只查这些", async ({ plant }) => {
  await publishThenBranch([PRIVATE_WORD]);
  await plant(repo);
  await fx.gitLocal(["checkout", "-q", "-B", "local-only", "main"]);
  const leaks = await commitLeaks(repo.tool, repo.dir, UNPUSHED);
  await fx.gitLocal(["checkout", "-q", "-B", "topic"]);
  const { outcome, expected, stderr } = await pushOverUnpushed(leaks);
  expect(outcome, stderr).toEqual(expected);
});

/** 在 base（没给就是孤儿）上提交带密钥、原话的旧提交，分支名 stale，留在上面。 */
async function commitStale(base: "main" | "orphan"): Promise<readonly string[]> {
  await fx.gitLocal(base === "main" ? ["checkout", "-q", "-b", "stale", "main"] : ["checkout", "-q", "--orphan", "stale"]);
  return commitLeaks(repo.tool, repo.dir, UNPUSHED);
}

/** 推上去再在远端删干净：远端没有这些提交了，本地的跟踪分支还在。 */
async function pushThenDeleteOnRemote(): Promise<void> {
  await fx.gitLocal(["push", "-q", "origin", "stale"]);
  await git(repo.tool, repo.remote, ["update-ref", "-d", "refs/heads/stale"]);
  await git(repo.tool, repo.remote, ["prune", "--expire=now"]);
}

function forgeTracking(name: string): () => Promise<void> {
  return async () => { await fx.gitLocal(["update-ref", `refs/remotes/origin/${name}`, "refs/heads/stale"]); };
}

it.each([
  { label: "伪造的，从主干长出来，旁边还有孤儿分支", base: "main", leave: forgeTracking("stale"), plant: ORPHAN.plant },
  { label: "伪造的，自己就是孤儿", base: "orphan", leave: forgeTracking("stale") },
  { label: "远端早删了，从主干长出来，旁边还有 17 条真的", base: "main", leave: pushThenDeleteOnRemote, plant: MANY.plant },
  { label: "远端早删了，自己就是孤儿", base: "orphan", leave: pushThenDeleteOnRemote },
  { label: "伪造的就是主干，旁边还有孤儿分支", base: "main", leave: forgeTracking("main"), plant: ORPHAN.plant },
  { label: "伪造的就是主干，而且跟远端没有共同历史", base: "orphan", leave: forgeTracking("main") },
] as const)("第 5 条：跟踪分支指着没推过的密钥、原话（$label）——照样拦下", async (stale) => {
  if ("plant" in stale) await stale.plant(repo);
  const leaks = await commitStale(stale.base);
  await stale.leave();
  const onRemote = await Promise.all(leaks.map((sha) => hasCommit(repo.tool, repo.remote, sha)));
  expect(onRemote, "夹具没造对：远端还有这些提交").toEqual([false, false]);
  await fx.gitLocal(["checkout", "-q", "-b", "topic"]);
  const { outcome, expected, stderr } = await pushOverUnpushed(leaks);
  expect(outcome, stderr).toEqual(expected);
});
