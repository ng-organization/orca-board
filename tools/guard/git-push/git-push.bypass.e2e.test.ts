import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeFakeGitConfig } from "../../testing/fixtures/fake-git-home.ts";
import { buildFakeGitHubToken, runRealGit } from "../../testing/fixtures/guard-runner.ts";
import { listRefs, refusalProblems, runGitCommand } from "./git-push-shim-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

const IDENTITY_ENV = {
  GIT_AUTHOR_NAME: "Tester",
  GIT_AUTHOR_EMAIL: "tester@example.invalid",
  GIT_COMMITTER_NAME: "Tester",
  GIT_COMMITTER_EMAIL: "tester@example.invalid",
} as const;

let fx: GitPushFixture;
let baseSha: string;
let fakeToken: string;

// 每条都从「本地比远端多一个带密钥的提交」开始：绕过得逞，密钥就真的进了远端。
beforeEach(async () => {
  fx = await createGitPushFixture();
  baseSha = await fx.remoteRef();
  fakeToken = buildFakeGitHubToken();
  await fx.commitFile("secret.txt", `token=${fakeToken}\n`, "add secret");
});

afterEach(async () => {
  await fx.cleanup();
});

const setConfig = (key: string, value: string): Promise<string> =>
  fx.gitLocal(["config", "--local", key, value]);

it("仓库配置和全局配置里指向 push 的别名照样扫描，干净提交经别名照常推", async () => {
  await setConfig("alias.rp", "push");
  await writeFakeGitConfig(join(fx.tempDir, "fake-home"), "[alias]\n  gp = push origin main\n");

  const repoAlias = await runGitCommand(fx, ["rp", "origin", "main"]);
  expect(refusalProblems(repoAlias, ["github-pat"], [fakeToken])).toEqual([]);
  const globalAlias = await runGitCommand(fx, ["gp"]);
  expect(refusalProblems(globalAlias, ["github-pat"], [fakeToken])).toEqual([]);

  await fx.gitLocal(["reset", "-q", "--hard", baseSha]);
  const cleanSha = await fx.commitFile("clean.txt", "干净提交\n", "clean commit");
  const clean = await runGitCommand(fx, ["rp", "origin", "main"]);
  expect(clean.code, clean.stderr).toBe(0);
  expect(await fx.remoteRef()).toBe(cleanSha);
});

it("! 开头的 shell 别名、send-pack、+ 强推 refspec、rebase -x 直接拒绝", async () => {
  await setConfig("alias.bang", "!git push origin main");
  for (const [args, reason] of [
    [["bang"], "shell 别名"],
    [["send-pack", fx.remoteRepo, "HEAD:refs/heads/main"], "send-pack"],
    [["push", "origin", "+HEAD:refs/heads/main"], "强推"],
    [["rebase", "-x", "git push origin HEAD:refs/heads/main", "HEAD~1"], "-x"],
  ] as const) {
    const res = await runGitCommand(fx, args);
    expect(refusalProblems(res, ["已拦下", reason]), args.join(" ")).toEqual([]);
  }
});

it("仓库配置用 pushurl、insteadOf、pushInsteadOf 换仓，不能借「origin 已经有了」跳过扫描", async () => {
  // origin 已有这个带密钥的提交；换过去的仓库没有，推过去就是新泄漏。
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  const otherRepo = join(fx.tempDir, "other-public.git");
  await runRealGit(fx.realGitPath, fx.tempDir, ["init", "-q", "--bare", otherRepo], fx.baseEnv);

  for (const [key, value] of [
    ["remote.origin.pushurl", otherRepo],
    [`url.${otherRepo}.insteadOf`, fx.remoteRepo],
    [`url.${otherRepo}.pushInsteadOf`, fx.remoteRepo],
  ] as const) {
    await setConfig(key, value);
    const res = await runGitCommand(fx, ["push", "origin", "main"]);
    expect(refusalProblems(res, ["github-pat"], [fakeToken]), key).toEqual([]);
    expect(await listRefs(fx, otherRepo), `${key} 换过去的仓库不得收到任何引用`).toBe("");
    await fx.gitLocal(["config", "--local", "--unset", key]);
  }
});

it("受禁的 GIT_* 变量明说拒绝，不悄悄丢掉；单数 GIT_CONFIG 骗不过别名查询", async () => {
  const benignConfig = join(fx.tempDir, "benign.gitconfig");
  await writeFile(benignConfig, "[alias]\n  s = status\n");
  await setConfig("alias.s", "push origin HEAD:main");
  for (const [args, name, value] of [
    [["s"], "GIT_CONFIG", benignConfig],
    [["status"], "GIT_SSH_COMMAND", "/bin/false"],
    [["status"], "GIT_DIR", join(fx.localRepo, ".git")],
    [["status"], "GIT_INDEX_FILE", join(fx.tempDir, "alt.idx")],
  ] as const) {
    const res = await runGitCommand(fx, args, { env: { [name]: value } });
    expect(refusalProblems(res, [`环境变量（${name}）`]), name).toEqual([]);
  }
});

it("GIT_SEQUENCE_EDITOR 往变基待办里追加 exec 推送：替身在启动前就拒绝", async () => {
  // exec 里的 git 走 exec-path 下的真 git，不经过替身，所以只能在这里拦。
  const res = await runGitCommand(fx, ["rebase", "-q", "-i", "HEAD~1"], {
    env: { ...IDENTITY_ENV, TERM: "dumb", GIT_SEQUENCE_EDITOR: "/usr/bin/tee -a" },
    stdin: "exec git push -q origin HEAD:refs/heads/main\n",
  });
  expect(refusalProblems(res, ["已拦下", "GIT_SEQUENCE_EDITOR"])).toEqual([]);
});

it("--namespace 的值写成 -C<良性仓>，骗不过别名查询：! 别名不执行，push 别名照样扫描", async () => {
  const benignRepo = join(fx.tempDir, "benign-alias-repo");
  await runRealGit(fx.realGitPath, fx.tempDir, ["init", "-q", benignRepo], fx.baseEnv);
  const marker = join(fx.tempDir, "shell-alias-ran");
  for (const [name, value] of [["s", "push"], ["sh", `!: > "${marker}"`]] as const) {
    await runRealGit(fx.realGitPath, benignRepo, ["config", `alias.${name}`, "status"], fx.baseEnv);
    await setConfig(`alias.${name}`, value);
  }

  const shell = await runGitCommand(fx, ["--namespace", `-C${benignRepo}`, "sh"]);
  expect(refusalProblems(shell, ["shell 别名"])).toEqual([]);
  expect(existsSync(marker), "! 别名不得执行").toBe(false);
  const push = await runGitCommand(fx, ["--namespace", `-C${benignRepo}`, "s", "origin", "main"]);
  expect(refusalProblems(push, ["github-pat"], [fakeToken])).toEqual([]);
});
