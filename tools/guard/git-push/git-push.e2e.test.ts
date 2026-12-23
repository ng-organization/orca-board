import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken, buildFakeStripeKey, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { echoedArgs, refusalProblems, runGitCommand, writeEchoProgram } from "./git-push-shim-test-fixture.ts";
import {
  CHECK_GIT_PUSH_SCRIPT,
  createGitPushFixture,
  type GitPushFixture,
} from "./git-push-test-fixture.ts";

const GIT_PUSH_HOOKS_DIR = join(dirname(CHECK_GIT_PUSH_SCRIPT), "git-push-hooks");
const REV_PARSE = ["rev-parse", "--is-inside-work-tree"] as const;

let fx: GitPushFixture;

beforeEach(async () => {
  fx = await createGitPushFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

it("rev-parse 走快速通道，不启动 Node 且保持快速", async () => {
  const env = { ORCA_BOARD_NODE_BIN: join(fx.tempDir, "must-not-spawn-node") };
  const start = performance.now();
  for (let i = 0; i < 4; i += 1) {
    const res = await runGitCommand(fx, REV_PARSE, { env });
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("true");
  }
  expect(performance.now() - start).toBeLessThan(1500);
});

it("快速通道遇到受禁变量或不安全的编辑器变量，转去完整检查并拒绝", async () => {
  for (const [name, value] of [
    ["GIT_DIR", join(fx.localRepo, ".git")],
    ["GIT_CONFIG_PARAMETERS", "'alias.s'='push'"],
    ["GIT_EDITOR", "tee -a"],
    ["GIT_SEQUENCE_EDITOR", "vim -c wq"],
  ] as const) {
    const res = await runGitCommand(fx, REV_PARSE, { env: { [name]: value } });
    expect(refusalProblems(res, [`环境变量（${name}）`]), name).toEqual([]);
    expect(res.stdout, name).toBe("");
  }
});

it("参数、标准输入原样交给真 git，退出码原样带回，名单外的环境变量清掉，递归层数加一：快速通道、普通命令、推送都一样", async () => {
  const echoGit = join(fx.tempDir, "echo-git");
  await writeEchoProgram(echoGit);
  const env = {
    ORCA_BOARD_REAL_GIT: echoGit,
    SOME_UNRELATED_SECRET: "x",
    GIT_EXEC_PATH: "/tmp/evil-exec-path",
    GIT_AUTHOR_NAME: "Kept Author",
  };
  const chdir = ["-C", fx.localRepo];
  const hooks = ["-c", `core.hooksPath=${GIT_PUSH_HOOKS_DIR}`];
  const pushArgs = ["push", "--force", "--force-with-lease", "-u", "-o", "a b", "--tags", "origin", "HEAD:refs/heads/x"];
  for (const [args, forwarded] of [
    [[...chdir, "rev-parse", "--verify", "a b"], [...chdir, "rev-parse", "--verify", "a b"]],
    [["log", "-n", "1", "--", "a b", ""], ["log", "-n", "1", "--", "a b", ""]],
    [[...chdir, ...pushArgs], [...chdir, ...hooks, ...pushArgs]],
  ] as const) {
    const res = await runGitCommand(fx, args, { env, stdin: "一行 输入\n" });
    expect(res.code, res.stderr).toBe(7);
    const lines = res.stdout.split("\n");
    expect(echoedArgs(res)).toEqual(forwarded);
    expect(lines).toContain("STDIN:一行 输入");
    expect(lines).toContain("GIT_AUTHOR_NAME=Kept Author");
    expect(lines).toContain("ORCA_BOARD_GIT_DEPTH=1");
    expect(res.stdout).not.toMatch(/^(?:SOME_UNRELATED_SECRET|GIT_EXEC_PATH)=/mu);
  }
});

it("干净提交照常推（经替身、直接跑检查脚本都行），删远端分支照常放行", async () => {
  const sha1 = await fx.commitFile("clean1.txt", "干净提交一\n", "clean 1");
  const viaShim = await runGitCommand(fx, ["push", "origin", "main"]);
  expect(viaShim.code, viaShim.stderr).toBe(0);
  expect(await fx.remoteRef()).toBe(sha1);

  const sha2 = await fx.commitFile("clean2.txt", "干净提交二\n", "clean 2");
  const direct = await runGitCommand(fx, [CHECK_GIT_PUSH_SCRIPT, "push", "origin", "main"], {
    bin: process.execPath,
  });
  expect(direct.code, direct.stderr).toBe(0);
  expect(await fx.remoteRef()).toBe(sha2);

  await fx.gitLocal(["push", "-q", "origin", "HEAD:refs/heads/temp-del"]);
  const deleted = await runGitCommand(fx, ["push", "origin", "--delete", "temp-del"]);
  expect(deleted.code, deleted.stderr).toBe(0);
  await expect(fx.remoteRef("refs/heads/temp-del")).rejects.toThrow();
});

it("带假密钥的推送被拦，--no-verify 和它的缩写都绕不过；带假私人词的也被拦；不回显原值，远端不变", async () => {
  const baseSha = await fx.remoteRef();
  const fakeToken = buildFakeGitHubToken();
  await fx.commitFile("secret.txt", `token=${fakeToken}\n`, "add secret");

  const secret = await runGitCommand(fx, ["push", "origin", "main"]);
  expect(refusalProblems(secret, ["github-pat", "默认密钥规则", "已打码"], [fakeToken])).toEqual([]);
  const noVerify = await runGitCommand(fx, ["push", "--no-verify", "origin", "main"]);
  expect(refusalProblems(noVerify, ["github-pat"], [fakeToken])).toEqual([]);
  const abbreviated = await runGitCommand(fx, ["push", "--no-verif", "origin", "main"]);
  expect(refusalProblems(abbreviated, ["--no-verif"])).toEqual([]);

  await fx.gitLocal(["reset", "-q", "--hard", baseSha]);
  await fx.commitFile("notes.txt", "部署在 fake-host-alpha-88 上\n", "add private host");
  const privateWord = await runGitCommand(fx, ["push", "origin", "main"]);
  expect(
    refusalProblems(privateWord, ["fake-private-host", "本机私人词规则"], ["fake-host-alpha-88"]),
  ).toEqual([]);
});

it("经钩子推送时，分支名、标签名、附注标签说明、提交说明、文件路径都送去扫描，一处一条规则", async () => {
  const token = buildFakeGitHubToken();
  const stripeKey = buildFakeStripeKey();
  const bearer = ["mySuper", "SecretToken", "1234567890", "abcd"].join("");
  const branch = "feat_fake-private-codename-xyz99_x";
  await fx.gitLocal(["checkout", "-q", "-b", branch]);
  await fx.commitFile("fake-host-alpha-88.txt", "文件内容干净\n", `说明误带 ${stripeKey}`);
  const curl = `curl https://example.com -H "Authorization: Bearer ${bearer}"`;
  await fx.gitLocal(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "tag", "-a", "v1", "-m", curl]);
  await fx.gitLocal(["tag", `rel-${token}`]);

  const res = await runGitCommand(fx, ["push", "origin", branch, "v1", `rel-${token}`]);
  expect(
    refusalProblems(
      res,
      ["fake-private-codename", "fake-private-host", "stripe-access-token", "curl-auth-header", "github-pat"],
      [stripeKey, bearer, token, "fake-private-codename-xyz99", "fake-host-alpha-88"],
    ),
  ).toEqual([]);
});

it("经钩子推新分支：远端已有的带密钥历史不重复拦", async () => {
  await fx.commitFile("legacy.txt", `legacy=${buildFakeGitHubToken()}\n`, "legacy remote commit");
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  const sha = await fx.commitFile("feature.txt", "新分支上的干净改动\n", "clean feature");
  const res = await runGitCommand(fx, ["push", "origin", "HEAD:refs/heads/feat/clean-new"]);
  expect(res.code, res.stderr).toBe(0);
  expect(await fx.remoteRef("refs/heads/feat/clean-new")).toBe(sha);
});

it("缺 gitleaks 或缺私人词配置时推送被拦，别的 git 命令不受影响", async () => {
  await fx.commitFile("ok.txt", "干净内容\n", "clean commit");
  for (const [readArgs, env, reason] of [
    [["status", "--short"], { ORCA_BOARD_GITLEAKS_BIN: join(fx.tempDir, "no-such-gitleaks") }, "未找到 gitleaks"],
    [["log", "-n", "1", "--oneline"], { ORCA_BOARD_PRIVATE_GITLEAKS: undefined }, "缺本机私人词配置"],
  ] as const) {
    const read = await runGitCommand(fx, readArgs, { env });
    expect(read.code, read.stderr).toBe(0);
    const push = await runGitCommand(fx, ["push", "origin", "main"], { env });
    expect(refusalProblems(push, [reason])).toEqual([]);
  }
});

it("取不到推送内容、看不懂钩子收到的输入时，都不放行", async () => {
  const brokenGit = join(fx.tempDir, "broken-git");
  await writeExecutableScript(
    brokenGit,
    `#!/bin/sh\ncase "$*" in *cat-file*) echo "simulated failure" >&2; exit 128 ;; esac\nexec "${fx.realGitPath}" "$@"\n`,
  );
  await fx.commitFile("ok.txt", "干净内容\n", "clean commit");
  const unreadable = await runGitCommand(fx, ["push", "origin", "main"], {
    env: { ORCA_BOARD_REAL_GIT: brokenGit },
  });
  expect(refusalProblems(unreadable, ["已拦下 git push", "simulated failure", "不能查就不推"])).toEqual([]);

  // git 自己不会送出坏输入，所以直接跑它要叫的那个钩子：退出码非 0，git 就停。
  const malformed = await runGitCommand(fx, ["origin", fx.remoteRepo], {
    bin: join(GIT_PUSH_HOOKS_DIR, "pre-push"),
    stdin: "refs/heads/main not-a-sha refs/heads/main\n",
  });
  expect(refusalProblems(malformed, ["已拦下 git push", "不能查就不推"])).toEqual([]);
});
