// `check --repo`：按那个仓库本地记下的远端 main 扣掉已公开的段落；gh 一侧照绑定仓库和曾用地址找远端。真 git，不起命令行。
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import { openGhPublicMainSessionIfNeeded } from "./owner-quote-public-main.ts";
import {
  EXPECTED_PUBLIC_MAIN_SELF_CHECK,
  N,
  PUBLIC_FILE,
  Q,
  Q_THEN_N,
  Q_VARIANTS,
  createPublicMainWorkspace,
  git,
  leaksIn,
  leaksInFiles,
  selfCheckPublicMainFixture,
  snapshotFiles,
  writtenFilesSince,
  type PublicMainWorkspace,
} from "./owner-quote-public-main-test-fixture.ts";
import { check, createWorkspace, parseCheck, runInProcess, runSub } from "./owner-quote-test-fixture.ts";

let fixture: PublicMainWorkspace;

beforeAll(async () => {
  fixture = await createPublicMainWorkspace(await createWorkspace(), resolveNonShimGitBinary("git", process.env));
});

afterAll(cleanupGuardTempDirs);

async function matched(text: string, args: readonly string[]): Promise<boolean> {
  return (await check(fixture.ws, text, { args })).matched;
}

it("夹具自检：对话里挑出 Q、N 两句，都够线；远端 main 有 Q，本地 main 没有", async () => {
  const { tool, repoDir, conversationFile } = fixture;
  expect(selfCheckPublicMainFixture(conversationFile)).toEqual(EXPECTED_PUBLIC_MAIN_SELF_CHECK);
  expect(await git(tool, repoDir, ["show", `refs/remotes/origin/main:${PUBLIC_FILE}`])).toContain(Q);
  expect(await git(tool, repoDir, ["ls-tree", "-r", "--name-only", "main"])).not.toContain(PUBLIC_FILE);
});

it("公开过的 Q 换哪种写法都扣，不带 --repo 照拦；没公开的 N、同一行里没公开的那半照拦", async () => {
  const { repoDir } = fixture;
  const rows = [];
  for (const { label, text } of Q_VARIANTS) {
    rows.push({ label, withRepo: await matched(text, ["--repo", repoDir]), equalsForm: await matched(text, [`--repo=${repoDir}`]), withoutRepo: await matched(text, []) });
  }
  expect(rows).toEqual(Q_VARIANTS.map(({ label }) => ({ label, withRepo: false, equalsForm: false, withoutRepo: true })));
  const plainEnv = { ...fixture.ws.env, GIT_CONFIG_GLOBAL: undefined, GIT_CONFIG_NOSYSTEM: undefined };
  const viaPath = { ...plainEnv, ORCA_BOARD_REAL_GIT: undefined, PATH: dirname(fixture.tool.realGitPath) };
  for (const [label, env] of [["平常机器：没设 git 隔离变量", plainEnv], ["没配 ORCA_BOARD_REAL_GIT，从 PATH 找 git", viaPath]] as const) {
    expect((await check({ ...fixture.ws, env }, Q, { args: ["--repo", repoDir] })).matched, label).toBe(false);
  }
  expect([await matched(N, ["--repo", repoDir]), await matched(Q_THEN_N, ["--repo", repoDir])]).toEqual([true, true]);
});

it("只看 --remote 指的那个远端的 main（缺省 origin）；没有这个引用、不是 git 仓库都不扣", async () => {
  const { tool, repoDir, ws } = fixture;
  const plainDir = join(ws.dir, "not-a-repo");
  mkdirSync(plainDir);
  await git(tool, repoDir, ["remote", "add", "mirror", "https://example.invalid/org/mirror.git"]);
  await git(tool, repoDir, ["update-ref", "refs/remotes/mirror/main", "HEAD"]);
  await git(tool, repoDir, ["update-ref", "refs/remotes/mirror/side", "refs/remotes/origin/main"]);
  expect({
    origin: await matched(Q, ["--repo", repoDir, "--remote", "origin"]),
    mirrorWithoutQ: await matched(Q, ["--repo", repoDir, "--remote", "mirror"]),
    unknownRemote: await matched(Q, ["--repo", repoDir, "--remote=never-added"]),
    notARepo: await matched(Q, ["--repo", plainDir]),
  }).toEqual({ origin: false, mirrorWithoutQ: true, unknownRemote: true, notARepo: true });
  await git(tool, repoDir, ["update-ref", "refs/remotes/mirror/main", "refs/remotes/origin/main"]);
  await git(tool, repoDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  try {
    expect([await matched(Q, ["--repo", repoDir, "--remote", "mirror"]), await matched(Q, ["--repo", repoDir])]).toEqual([false, true]);
  } finally {
    await git(tool, repoDir, ["update-ref", "refs/remotes/origin/main", "refs/remotes/mirror/main"]);
  }
});

it.each([
  { label: "git 起不来", script: null, exitCode: 2 },
  { label: "列文件失败", script: `case "$*" in *ls-tree*) exit 128;; esac`, exitCode: 2 },
  { label: "读内容失败", script: `case "$*" in *cat-file*) exit 128;; esac`, exitCode: 2 },
  { label: "认不出仓库", script: `case "$*" in *rev-parse*) exit 128;; esac`, exitCode: 1 },
])("$label：公开过的 Q、没公开的 N 都不当成没查到", async ({ label, script, exitCode }) => {
  const brokenGit = join(fixture.ws.dir, `broken-git-${label}`);
  if (script !== null) writeFileSync(brokenGit, `#!/bin/sh\n${script}\nexec '${fixture.tool.realGitPath}' "$@"\n`, { mode: 0o755 });
  const ws = { ...fixture.ws, env: { ...fixture.ws.env, ORCA_BOARD_REAL_GIT: brokenGit }, cacheDir: join(fixture.ws.dir, `cache-${label}`) };
  const runs = [await runSub(ws, "check", Q, { args: ["--repo", fixture.repoDir] }), await runSub(ws, "check", N, { args: ["--repo", fixture.repoDir] })];
  expect(runs.map((r) => r.exitCode)).toEqual([exitCode, exitCode]);
  expect(runs.map((r) => r.stderr)).toEqual(runs.map(() => (exitCode === 2 ? "owner-quote: cache_io_error\n" : "")));
});

it("--remote 不带 --repo、update 带 --repo 或 --remote 都退出 2", async () => {
  const { ws, repoDir } = fixture;
  const runs = [];
  for (const argv of [["check", "--remote", "mirror"], ["update", "--repo", repoDir], ["update", "--remote", "mirror"]]) runs.push(await runInProcess(ws, argv, Q));
  const usageError = (reason: string): unknown => ({ exitCode: 2, stdout: "", stderr: `owner-quote: ${reason}\n` });
  expect(runs).toEqual([usageError("missing_repo"), usageError("unknown_option"), usageError("unknown_option")]);
});

it("带 --repo 跑过以后，新写下的文件和两路输出里没有原话、公开文件的文字和文件名、仓库路径", async () => {
  const { ws, repoDir, remoteDir, conversationFile } = fixture;
  const cacheDir = join(ws.dir, "fresh-cache");
  const before = snapshotFiles(ws.dir);
  const runs = [await runSub(ws, "update", "", { cacheDir })];
  for (const text of [Q, N, Q_THEN_N]) runs.push(await runSub(ws, "check", text, { cacheDir, args: ["--repo", repoDir] }));
  runs.push(await runSub(ws, "check", Q, { cacheDir, args: ["--repo", ws.claudeRoot] }));
  expect(runs.slice(1).map((r) => parseCheck(r).matched), "最后一次的 --repo 不是 git 仓库").toEqual([false, true, true, true]);

  const written = writtenFilesSince(ws.dir, before, ["remote.git"]);
  expect(written.map((f) => f.rel)).toEqual(expect.arrayContaining(["fresh-cache/owner-quote.sqlite", "fresh-cache/public-main.sqlite"]));
  const places = [repoDir, remoteDir, conversationFile, ws.claudeRoot, ws.dir, process.cwd()];
  expect(leaksInFiles(written, places)).toEqual([]);
  expect(runs.flatMap((r) => leaksIn(`${r.stdout}\n${r.stderr}`, places))).toEqual([]);
});

it("gh 一侧：目标是绑定仓库、远端还是曾用地址时也认得出；没配曾用地址、目标在集合外都不认", async () => {
  const { ws, tool, repoDir } = fixture;
  const [newRepo, oldRepo] = ["fake-new-org/fake-repo", "fake-old-org/fake-repo"];
  await git(tool, repoDir, ["remote", "add", "gh-old", `https://github.com/${oldRepo}.git`]);
  await git(tool, repoDir, ["update-ref", "refs/remotes/gh-old/main", "refs/remotes/origin/main"]);
  const opens = async (targetRepo: string, bound: Readonly<Record<string, string>>): Promise<boolean> => {
    const session = await openGhPublicMainSessionIfNeeded({ cacheDir: ws.cacheDir, cwd: repoDir, targetRepo, env: { ...ws.env, ...bound } });
    session?.close();
    return session !== undefined;
  };
  const both = { ORCA_BOARD_BOUND_REPO: newRepo, ORCA_BOARD_BOUND_REPO_ALIASES: oldRepo };
  expect({
    aliased: await opens(newRepo, both),
    withoutAliases: await opens(newRepo, { ORCA_BOARD_BOUND_REPO: newRepo }),
    outside: await opens("other-org/other-repo", both),
  }).toEqual({ aliased: true, withoutAliases: false, outside: false });
});
