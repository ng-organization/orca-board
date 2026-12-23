/**
 * 用真 gitleaks 查要发出去的文字。从参数里提取哪些文字、哪些文件，在单测里枚举；
 * 这里守的是：提取到的内容真的拿去查了，规则能查出来，理由点出规则和位置、不回显原值。
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { checkGhInvocation, createDefaultDeps, type GuardDeps } from "../../check-outbound-github.ts";
import {
  buildFakeGitHubToken,
  buildFakeStripeKey,
  commitTestFile,
  runRealGit,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import {
  WITHOUT_GIT_ISOLATION,
  createOutboundGhTargetFixture,
  type OutboundGhTargetFixture,
} from "./outbound-gh-target-test-fixture.ts";
import { allowedWith, deniedWith } from "./outbound-gh-decision-test-fixture.ts";

const TOKEN = buildFakeGitHubToken();
const PRIVATE_HOST = "fake-host-alpha-88";
const PRIVATE_CODENAME = "fake-private-codename-xyz99";

let fx: OutboundGhTargetFixture;

beforeAll(async () => {
  fx = await createOutboundGhTargetFixture();
  await writeFile(join(fx.tempDir, "clean.md"), "这是一段干净的正文说明。\n", "utf8");
  await writeFile(join(fx.tempDir, "secret.md"), `第一行正常\n第二行：${TOKEN}\n`, "utf8");
  await writeFile(join(fx.tempDir, "private.md"), `这里包含 ${PRIVATE_CODENAME} 词条\n`, "utf8");
  await writeFile(join(fx.tempDir, `${PRIVATE_CODENAME}.md`), `${TOKEN}\n`, "utf8");
});

afterAll(async () => {
  await fx.cleanup();
});

const check = (args: readonly string[], deps: GuardDeps = fx.createTestDeps()): ReturnType<typeof checkGhInvocation> =>
  checkGhInvocation(args, deps);

/** 拦下，理由含 needles 每一项，且不回显任何一个假密钥、假私人词。 */
const denied = (...needles: readonly string[]): unknown => deniedWith(needles, [TOKEN, PRIVATE_HOST, PRIVATE_CODENAME]);

const comment = (body: string): readonly string[] => ["issue", "comment", "1", "--body", body];

it("干净正文（内联、引用文件的相对和绝对路径、gh api、标准输入）全部放行，标准输入原样带出", async () => {
  const cleanFile = join(fx.tempDir, "clean.md");
  for (const args of [
    ["issue", "create", "--title", "功能说明", "--body", "干净正文"],
    ["issue", "comment", "23", "--body-file", cleanFile],
    ["issue", "comment", "23", "--body-file", "clean.md"],
    ["api", "repos/org/repo/issues/1/comments", "-F", `body=@${cleanFile}`],
  ]) {
    expect(await check(args), args.join(" ")).toEqual(allowedWith());
  }
  const stdinText = "来自标准输入的干净正文\n";
  expect(await check(["pr", "comment", "1", "--body-file", "-"], fx.createTestDeps({ stdinText }))).toEqual(
    allowedWith(Buffer.from(stdinText, "utf8")),
  );
});

it("内联文字带假密钥、假私人词时拦下，同一行写 gitleaks:allow 也不放过", async () => {
  expect(await check(["issue", "create", "--title", "bug", "--body", `token=${TOKEN}`])).toEqual(denied("github-pat", "默认密钥规则", "已打码"));
  expect(await check(["pr", "create", "--title", "feat", "--body", `部署在 ${PRIVATE_HOST} 上`])).toEqual(denied("fake-private-host", "本机私人词规则", "已打码"));
  expect(await check(["issue", "create", "--title", "bug", "--body", `token=${TOKEN} # gitleaks:allow`])).toEqual(denied("github-pat"));
  expect(await check(["pr", "comment", "1", "--body", `主机 ${PRIVATE_HOST} # gitleaks:allow`])).toEqual(denied("fake-private-host"));
});

/** 位置只写是哪个参数的第几个文件；文件名查过没问题才另起一行列出来。 */
const BODY_FILE = "引用文件（--body-file，第 1 个）";

it("引用文件和标准输入里的假密钥、假私人词都查出来，并点出来源和行号", async () => {
  expect(await check(["issue", "create", "--title", "t", "--body-file", "secret.md"])).toEqual(denied("github-pat", `${BODY_FILE} 第 2 行`, `\n${BODY_FILE}：secret.md`));
  expect(await check(["pr", "comment", "10", "-F", "private.md"])).toEqual(denied("fake-private-codename", `${BODY_FILE} 第 1 行`, `\n${BODY_FILE}：private.md`));
  expect(await check(["api", "repos/o/r/issues/1/comments", "--input", "private.md"])).toEqual(denied("fake-private-codename"));
  expect(await check(["api", "repos/o/r/issues/1/comments", "-F", "body=@secret.md"])).toEqual(denied("github-pat"));
  expect(await check(["issue", "comment", "23", "--body-file", "-"], fx.createTestDeps({ stdinText: `标准输入里的 ${TOKEN}\n` }))).toEqual(denied("github-pat", "标准输入 (-) 第 1 行"));
});

it("一次发几个文件时每个都查，不只查第一个", async () => {
  expect(await check(["release", "upload", "v1.0.0", "clean.md", "secret.md"])).toEqual(denied("github-pat", "引用文件（release 附件，第 2 个） 第 2 行"));
});

it("引用文件的内容命中、文件名又带私人词时，不把文件名写出来", async () => {
  expect(await check(["issue", "comment", "1", "--body-file", `${PRIVATE_CODENAME}.md`])).toEqual(denied("github-pat", `${BODY_FILE} 第 1 行`));
});

it("附件的内容、说明、文件名和标签名都查；说不准 gh 发哪个文件时也拦下", async () => {
  await writeFile(join(fx.tempDir, "clean.md#two.md"), "干净\n", "utf8");
  const attach = (value: string): readonly string[] => ["issue", "comment", "1", "--attach", value];
  expect(await check(attach("clean.md#图片说明"))).toEqual(allowedWith());
  expect(await check(["release", "create", "v1.0.0", "clean.md"])).toEqual(allowedWith());
  expect(await check(attach("secret.md"))).toEqual(denied("github-pat"));
  expect(await check(attach(`clean.md#${PRIVATE_HOST}`))).toEqual(denied("fake-private-host", "--attach 说明"));
  expect(await check(["release", "create", "v1.0.0", "secret.md"])).toEqual(denied("github-pat"));
  await writeFile(join(fx.tempDir, `${PRIVATE_HOST}.txt`), "干净\n", "utf8");
  expect(await check(["release", "upload", "v1.0.0", `${PRIVATE_HOST}.txt`])).toEqual(denied("fake-private-host", "文件名（第 1 个）"));
  expect(await check(["release", "create", PRIVATE_HOST])).toEqual(denied("fake-private-host", "标签名"));
  expect(await check(attach("clean.md#two.md"))).toEqual(denied("不止一种拆法"));
  expect(await check(["release", "upload", "v1.0.0", "cl*.md"])).toEqual(denied("通配符"));
});

const STRIPE = buildFakeStripeKey();
for (const [where, body] of [
  ["后面是英文句号", `请检查 ${STRIPE}.`],
  ["后面是英文逗号", `密钥列表：${STRIPE}, 其余略`],
  ["夹在英文括号里", `(${STRIPE})`],
  ["夹在中文和中文句号之间", `配置里写了${STRIPE}。`],
  ["夹在中文括号里", `（${STRIPE}）`],
] as const) {
  it(`密钥紧贴别的字符照样查出：${where}`, async () => {
    expect(await check(comment(body))).toEqual(deniedWith(["stripe"], [STRIPE]));
  });
}

it("跨行的 curl 授权头照样查出", async () => {
  const bearer = ["mySuper", "SecretToken", "1234567890", "abcd"].join("");
  const body = [
    "curl https://example.com \\",
    "  -X POST \\",
    '  -H "Accept: application/json" \\',
    '  -H "User-Agent: test" \\',
    `  -H "Authorization: Bearer ${bearer}"`,
  ].join("\n");
  expect(await check(comment(body))).toEqual(deniedWith(["curl-auth-header"], [bearer]));
});

it("私人词配置里没有规则、不是文件时，发文字的命令拦下", async () => {
  const noRules = join(fx.tempDir, "no-rules.toml");
  await writeFile(noRules, "# 还没写规则\n", "utf8");
  for (const privateConfigPath of [noRules, fx.tempDir, join(fx.tempDir, "missing.toml")]) {
    expect(await check(comment(`部署在 ${PRIVATE_HOST} 上`), fx.createTestDeps({ privateConfigPath }))).toEqual(denied("缺本机私人词配置"));
  }
});

it("gitleaks 不存在或自己报错时，发文字的命令拦下", async () => {
  const gitleaksBin = join(fx.tempDir, "no-such-gitleaks");
  expect(await check(comment("干净正文"), fx.createTestDeps({ gitleaksBin }))).toEqual(denied("未找到 gitleaks"));
  await writeFile(join(fx.tempDir, "broken.toml"), "[[rules]]\nregex = '''('''\n", "utf8");
  expect(await check(comment("干净正文"), fx.createTestDeps({ privateConfigPath: join(fx.tempDir, "broken.toml") }))).toEqual(denied("本机私人词规则扫描失败", "不能查就不发"));
});

it("gitleaks 路径没设、是空白、不是绝对路径时，发文字的命令拦下，不去 PATH 里找", async () => {
  for (const [bin, why] of [[undefined, "未设置 ORCA_BOARD_GITLEAKS_BIN"], ["  ", "未设置 ORCA_BOARD_GITLEAKS_BIN"], ["gitleaks", "必须是绝对路径"]] as const) {
    const env = { ...fx.env, ORCA_BOARD_BOUND_REPO: undefined, ORCA_BOARD_GITLEAKS_BIN: bin };
    const deps = createDefaultDeps({ env, homeDir: fx.fakeHomeDir, cwd: fx.tempDir, stdinIsTTY: true });
    expect(await check(comment(`token=${TOKEN}`), deps)).toEqual(denied("扫描失败", why, "不能查就不发"));
  }
  expect(await check(comment(`token=${TOKEN}`), fx.createTestDeps({ gitleaksBin: "gitleaks" }))).toEqual(denied("扫描失败", "必须是绝对路径"));
});

it("gh pr create --fill、-df 查本分支新增的提交说明：带假密钥拦下，干净的放行", async () => {
  const repoDir = await fx.makeDir("");
  const { env, realGitPath } = fx;
  const commit = (fileName: string, message: string): Promise<string> =>
    commitTestFile({ realGitPath, repoDir, env, fileName, content: "ok\n", message });
  const deps = createDefaultDeps({
    env: { ...env, ...WITHOUT_GIT_ISOLATION, ORCA_BOARD_BOUND_REPO: undefined },
    homeDir: fx.fakeHomeDir,
    cwd: repoDir,
    stdinIsTTY: true,
  });
  await commit("a.txt", "clean init");
  await runRealGit(realGitPath, repoDir, ["checkout", "-q", "-b", "feat"], env);
  await commit("b.txt", `feat: 带假密钥 ${TOKEN}`);
  expect(await check(["pr", "create", "--fill"], deps)).toEqual(denied("github-pat", "--fill 提交说明"));
  expect(await check(["pr", "create", "-df"], deps)).toEqual(denied("github-pat", "--fill 提交说明"));

  await runRealGit(realGitPath, repoDir, ["checkout", "-q", "-b", "feat-clean", "main"], env);
  await commit("c.txt", "clean feat");
  expect(await check(["pr", "create", "--fill", "--base", "main"], deps)).toEqual(allowedWith());
});

it("gh pr create --fill 查本分支比远端多出来的每个提交：带假密钥的在本地 main 上、后面又有干净提交，照样拦下", async () => {
  const repoDir = await fx.makeDir("");
  const { env, realGitPath } = fx;
  const commit = (fileName: string, message: string): Promise<string> =>
    commitTestFile({ realGitPath, repoDir, env, fileName, content: "ok\n", message });
  const pushed = await commit("a.txt", "clean init");
  await runRealGit(realGitPath, repoDir, ["update-ref", "refs/remotes/origin/main", pushed], env);
  await commit("b.txt", `feat: 带假密钥 ${TOKEN}`);
  await runRealGit(realGitPath, repoDir, ["checkout", "-q", "-b", "feat"], env);
  await commit("c.txt", "clean feat");
  const deps = createDefaultDeps({ env: { ...env, ORCA_BOARD_BOUND_REPO: undefined }, homeDir: fx.fakeHomeDir, cwd: repoDir, stdinIsTTY: true });
  for (const base of [[], ["--base", "main"]]) {
    expect(await check(["pr", "create", "--fill", ...base], deps), base.join(" ")).toEqual(denied("github-pat", "--fill 提交说明"));
  }
});

it("gh pr create --fill 读不到提交说明时拦下，不当成没有提交说明：没有真 git、不在仓库里、git log 自己报错", async () => {
  const repoDir = await fx.makeDir("");
  await commitTestFile({ realGitPath: fx.realGitPath, repoDir, env: fx.env, fileName: "a.txt", content: "ok\n", message: "clean" });
  const fill = (cwd: string, realGit: string | undefined): ReturnType<typeof check> => {
    const env = { ...fx.env, ORCA_BOARD_BOUND_REPO: undefined, ORCA_BOARD_REAL_GIT: realGit };
    return check(["pr", "create", "--fill"], createDefaultDeps({ env, homeDir: fx.fakeHomeDir, cwd, stdinIsTTY: true }));
  };
  const unreadable = (why: string): unknown => denied("无法读取 --fill 对应的提交说明", why, "不能查就不发");
  expect(await fill(repoDir, fx.realGitPath)).toEqual(allowedWith());
  expect(await fill(repoDir, undefined)).toEqual(unreadable("未设置 ORCA_BOARD_REAL_GIT"));
  expect(await fill(repoDir, join(repoDir, "no-such-git"))).toEqual(unreadable("ORCA_BOARD_REAL_GIT"));
  expect(await fill(await fx.makeDir(null), fx.realGitPath)).toEqual(unreadable("not a git repository"));

  // 读到一半才失败：已经读出来的那点是干净的，也不能当成读完了。
  for (const [name, stderr, why] of [["loud", "simulated log failure", "simulated log failure"], ["silent", "", "git log 退出码 3"]] as const) {
    const brokenGit = join(repoDir, `git-broken-log-${name}`);
    await writeExecutableScript(
      brokenGit,
      `#!/usr/bin/env bash\nif [ "$1" = log ]; then echo clean; printf '%s' "${stderr}" >&2; exit 3; fi\nexec "${fx.realGitPath}" "$@"\n`,
    );
    expect(await fill(repoDir, brokenGit)).toEqual(unreadable(why));
  }
});
