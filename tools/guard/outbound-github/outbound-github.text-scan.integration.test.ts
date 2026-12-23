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
  await writeFile(join(fx.tempDir, "clean.md#two.md"), "干净\n", "utf8");
  await writeFile(join(fx.tempDir, `${PRIVATE_HOST}.txt`), "干净\n", "utf8");
});

afterAll(async () => {
  await fx.cleanup();
});

const check = (args: readonly string[], deps: GuardDeps = fx.createTestDeps()): ReturnType<typeof checkGhInvocation> =>
  checkGhInvocation(args, deps);

/**
 * 密钥、私人词各扫一遍，点名文件前文件名还要再各扫一遍。送来的文字里埋了这一遍该查出的东西才真起 gitleaks，
 * 没埋的直接算干净；干净内容真扫不误拦，由上面几条「放行」的守。
 */
const checkPlanted = (args: readonly string[], stdinText?: string): ReturnType<typeof checkGhInvocation> => {
  const deps = fx.createTestDeps(stdinText === undefined ? {} : { stdinText });
  const planted = { default: [TOKEN], private: [PRIVATE_HOST, PRIVATE_CODENAME] };
  return check(args, {
    ...deps,
    runGitleaksStdin: (req) =>
      planted[req.mode].some((text) => req.input.includes(text)) ? deps.runGitleaksStdin(req) : Promise.resolve({ kind: "clean" }),
  });
};

/** 拦下，理由含 needles 每一项，且不回显任何一个假密钥、假私人词。 */
const denied = (...needles: readonly string[]): unknown => deniedWith(needles, [TOKEN, PRIVATE_HOST, PRIVATE_CODENAME]);

const comment = (body: string): readonly string[] => ["issue", "comment", "1", "--body", body];

const attach = (value: string): readonly string[] => ["issue", "comment", "1", "--attach", value];

it.each([
  { from: "内联", args: () => ["issue", "create", "--title", "功能说明", "--body", "干净正文"] },
  { from: "引用文件的绝对路径", args: () => ["issue", "comment", "23", "--body-file", join(fx.tempDir, "clean.md")] },
  { from: "引用文件的相对路径", args: () => ["issue", "comment", "23", "--body-file", "clean.md"] },
  { from: "gh api", args: () => ["api", "repos/org/repo/issues/1/comments", "-F", `body=@${join(fx.tempDir, "clean.md")}`] },
  { from: "带说明的附件", args: () => attach("clean.md#图片说明") },
  { from: "release 附件", args: () => ["release", "create", "v1.0.0", "clean.md"] },
])("干净正文放行：$from", async ({ args }) => {
  expect(await check(args())).toEqual(allowedWith());
});

it("干净正文放行：标准输入，内容原样带出", async () => {
  const stdinText = "来自标准输入的干净正文\n";
  expect(await check(["pr", "comment", "1", "--body-file", "-"], fx.createTestDeps({ stdinText }))).toEqual(
    allowedWith(Buffer.from(stdinText, "utf8")),
  );
});

/** 位置只写是哪个参数的第几个文件；文件名查过没问题才另起一行列出来。 */
const BODY_FILE = "引用文件（--body-file，第 1 个）";
const API_COMMENT = ["api", "repos/o/r/issues/1/comments"];

interface DeniedCase {
  readonly what: string;
  readonly args: readonly string[];
  readonly stdinText?: string;
  readonly needles: readonly string[];
}

it.each<DeniedCase>([
  { what: "假密钥", args: ["issue", "create", "--title", "bug", "--body", `token=${TOKEN}`], needles: ["github-pat", "默认密钥规则", "已打码"] },
  { what: "假私人词", args: ["pr", "create", "--title", "feat", "--body", `部署在 ${PRIVATE_HOST} 上`], needles: ["fake-private-host", "本机私人词规则", "已打码"] },
  { what: "假密钥，同一行写 gitleaks:allow", args: ["issue", "create", "--title", "bug", "--body", `token=${TOKEN} # gitleaks:allow`], needles: ["github-pat"] },
  { what: "假私人词，同一行写 gitleaks:allow", args: ["pr", "comment", "1", "--body", `主机 ${PRIVATE_HOST} # gitleaks:allow`], needles: ["fake-private-host"] },
])("内联文字拦下：$what", async ({ args, needles }) => {
  expect(await checkPlanted(args)).toEqual(denied(...needles));
});

it.each<DeniedCase>([
  { what: "--body-file 里的假密钥", args: ["issue", "create", "--title", "t", "--body-file", "secret.md"], needles: ["github-pat", `${BODY_FILE} 第 2 行`, `\n${BODY_FILE}：secret.md`] },
  { what: "-F 里的假私人词", args: ["pr", "comment", "10", "-F", "private.md"], needles: ["fake-private-codename", `${BODY_FILE} 第 1 行`, `\n${BODY_FILE}：private.md`] },
  { what: "gh api --input 里的假私人词", args: [...API_COMMENT, "--input", "private.md"], needles: ["fake-private-codename"] },
  { what: "gh api -F body=@ 里的假密钥", args: [...API_COMMENT, "-F", "body=@secret.md"], needles: ["github-pat"] },
  { what: "标准输入里的假密钥", args: ["issue", "comment", "23", "--body-file", "-"], stdinText: `标准输入里的 ${TOKEN}\n`, needles: ["github-pat", "标准输入 (-) 第 1 行"] },
])("引用文件和标准输入里的都查出来，并点出来源和行号：$what", async ({ args, stdinText, needles }) => {
  expect(await checkPlanted(args, stdinText)).toEqual(denied(...needles));
});

it("一次发几个文件时每个都查，不只查第一个", async () => {
  expect(await checkPlanted(["release", "upload", "v1.0.0", "clean.md", "secret.md"])).toEqual(denied("github-pat", "引用文件（release 附件，第 2 个） 第 2 行"));
});

it("引用文件的内容命中、文件名又带私人词时，不把文件名写出来", async () => {
  expect(await checkPlanted(["issue", "comment", "1", "--body-file", `${PRIVATE_CODENAME}.md`])).toEqual(denied("github-pat", `${BODY_FILE} 第 1 行`));
});

it.each<DeniedCase>([
  { what: "附件内容", args: attach("secret.md"), needles: ["github-pat"] },
  { what: "附件说明", args: attach(`clean.md#${PRIVATE_HOST}`), needles: ["fake-private-host", "--attach 说明"] },
  { what: "release 附件内容", args: ["release", "create", "v1.0.0", "secret.md"], needles: ["github-pat"] },
  { what: "release 附件文件名", args: ["release", "upload", "v1.0.0", `${PRIVATE_HOST}.txt`], needles: ["fake-private-host", "文件名（第 1 个）"] },
  { what: "标签名", args: ["release", "create", PRIVATE_HOST], needles: ["fake-private-host", "标签名"] },
  { what: "说不准附件是哪个文件", args: attach("clean.md#two.md"), needles: ["不止一种拆法"] },
  { what: "附件写了通配符", args: ["release", "upload", "v1.0.0", "cl*.md"], needles: ["通配符"] },
])("附件的内容、说明、文件名和标签名都查：$what，拦下", async ({ args, needles }) => {
  expect(await checkPlanted(args)).toEqual(denied(...needles));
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

/** 新建一个仓库，返回提交函数，和在这个仓库里跑检查的函数。 */
async function openFillRepo(extraEnv: Readonly<Record<string, string | undefined>>): Promise<{
  readonly git: (...args: readonly string[]) => Promise<string>;
  readonly commit: (fileName: string, message: string) => Promise<string>;
  readonly create: (...args: readonly string[]) => ReturnType<typeof checkGhInvocation>;
}> {
  const repoDir = await fx.makeDir("");
  const { env, realGitPath } = fx;
  const deps = createDefaultDeps({
    env: { ...env, ...extraEnv, ORCA_BOARD_BOUND_REPO: undefined },
    homeDir: fx.fakeHomeDir,
    cwd: repoDir,
    stdinIsTTY: true,
  });
  return {
    git: (...args) => runRealGit(realGitPath, repoDir, args, env),
    commit: (fileName, message) => commitTestFile({ realGitPath, repoDir, env, fileName, content: "ok\n", message }),
    create: (...args) => check(["pr", "create", ...args], deps),
  };
}

it.each(["--fill", "-df"])("gh pr create --fill、-df 查本分支新增的提交说明：带假密钥时 %s 拦下", async (flag) => {
  const repo = await openFillRepo(WITHOUT_GIT_ISOLATION);
  await repo.commit("a.txt", "clean init");
  await repo.git("checkout", "-q", "-b", "feat");
  await repo.commit("b.txt", `feat: 带假密钥 ${TOKEN}`);
  expect(await repo.create(flag)).toEqual(denied("github-pat", "--fill 提交说明"));
});

it("gh pr create --fill、-df 查本分支新增的提交说明：别的分支带假密钥，本分支干净的放行", async () => {
  const repo = await openFillRepo(WITHOUT_GIT_ISOLATION);
  await repo.commit("a.txt", "clean init");
  await repo.git("checkout", "-q", "-b", "feat");
  await repo.commit("b.txt", `feat: 带假密钥 ${TOKEN}`);
  await repo.git("checkout", "-q", "-b", "feat-clean", "main");
  await repo.commit("c.txt", "clean feat");
  expect(await repo.create("--fill", "--base", "main")).toEqual(allowedWith());
});

it.each([
  { base: "没写 --base", args: [] },
  { base: "--base main", args: ["--base", "main"] },
])("gh pr create --fill 查本分支比远端多出来的每个提交（$base）：带假密钥的在本地 main 上、后面又有干净提交，照样拦下", async ({ args }) => {
  const repo = await openFillRepo({});
  const pushed = await repo.commit("a.txt", "clean init");
  await repo.git("update-ref", "refs/remotes/origin/main", pushed);
  await repo.commit("b.txt", `feat: 带假密钥 ${TOKEN}`);
  await repo.git("checkout", "-q", "-b", "feat");
  await repo.commit("c.txt", "clean feat");
  expect(await repo.create("--fill", ...args)).toEqual(denied("github-pat", "--fill 提交说明"));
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
