/**
 * 经替身启动脚本起进程，只测进程边界：检查真的接上了、环境变量带到了、
 * 拦下时退出码是 1 且真 gh 零调用、放行时参数、标准输入、输出和退出码跟真 gh 一致。
 * 各种写法的枚举在 outbound-github.test.ts 和 packages/outbound-args 的单测里。
 */
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  buildFakeGitHubToken,
  commitTestFile,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { readGhCalls, writeRecordingGh } from "../../testing/real-program-guard/guard-workspace.ts";
import { textWith } from "./outbound-gh-decision-test-fixture.ts";
import {
  BOUND_REPO,
  OTHER_REPO,
  WITHOUT_GIT_ISOLATION,
  createOutboundGhTargetFixture,
  httpsUrl,
  remoteConfig,
  rewriteConfig,
  type EnvOverrides,
  type OutboundGhTargetFixture,
} from "./outbound-gh-target-test-fixture.ts";
import { OUTBOUND_GH_SCRIPT } from "./outbound-gh-test-fixture.ts";

const REAL_GH_EXIT = 37;
const REAL_GH_STDOUT = "REAL_GH_OK";
const RERUN = ["run", "rerun", "123", "--failed"] as const;

let fx: OutboundGhTargetFixture;
let shimBin: string;
let realGh: string;
let logPath: string;
let boundDir: string;
let otherDir: string;
let plainDir: string;

beforeAll(async () => {
  fx = await createOutboundGhTargetFixture();
  shimBin = join(fx.tempDir, "shim-bin", "gh");
  realGh = join(fx.tempDir, "real-bin", "gh");
  logPath = join(fx.tempDir, "real-gh-calls.log");
  await mkdir(dirname(shimBin));
  await mkdir(dirname(realGh));
  await writeExecutableScript(
    shimBin,
    `#!/usr/bin/env bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`,
  );
  await writeRecordingGh({ path: realGh, logPath, exitCode: REAL_GH_EXIT, stdout: REAL_GH_STDOUT });
  boundDir = await fx.makeDir(remoteConfig("origin", httpsUrl(BOUND_REPO)));
  otherDir = await fx.makeDir(remoteConfig("origin", httpsUrl(OTHER_REPO)));
  plainDir = await fx.makeDir(null);
});

afterAll(async () => {
  await fx.cleanup();
});

interface GhRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: readonly (readonly string[])[];
}

async function gh(cwd: string, args: readonly string[], env: EnvOverrides = {}, stdin?: string): Promise<GhRun> {
  await rm(logPath, { force: true });
  const res = await spawnCommand({
    bin: shimBin,
    args,
    cwd,
    env: {
      ...fx.env,
      PATH: [dirname(shimBin), dirname(realGh), fx.env["PATH"]].join(delimiter),
      ORCA_BOARD_REAL_GH: realGh,
      ...env,
    },
    ...(stdin !== undefined ? { stdin } : {}),
  });
  return { ...res, calls: await readGhCalls(logPath) };
}

/** 退出码 1、没有输出、真 gh 零调用；stderr 含 needles 每一项，不含 forbidden。 */
const blocked = (needles: readonly string[], forbidden: readonly string[] = []): unknown => ({
  code: 1,
  stdout: "",
  stderr: textWith(["已拦下", ...needles], forbidden),
  calls: [],
});

/** 真 gh 只调一次、参数原样，输出和退出码都是真 gh 的，替身自己不出声。 */
const passed = (args: readonly string[]): unknown => ({
  code: REAL_GH_EXIT,
  stdout: REAL_GH_STDOUT,
  stderr: "",
  calls: [[...args]],
});

it("当前目录远端是别的仓库时拦下，不调真 gh", async () => {
  expect(await gh(otherDir, RERUN)).toEqual(blocked(["不一致", "绑定", OTHER_REPO]));
  expect(await gh(otherDir, ["issue", "comment", "1", "--body", "hello"])).toEqual(
    blocked(["已拦下 gh issue comment：", "不一致", OTHER_REPO]),
  );
});

it("当前目录远端是绑定仓库时放行：参数（含空格、空串、引号、换行）、输出和退出码跟真 gh 一致", async () => {
  expect(await gh(boundDir, RERUN)).toEqual(passed(RERUN));
  const search = ["pr", "list", "--search", "is:open  两个空格 \"引号\" $HOME *", "--label", ""];
  expect(await gh(boundDir, search)).toEqual(passed(search));
  const comment = ["issue", "comment", "1", "--body", "第一行 干净\n\n第三行 '单引号'\n"];
  expect(await gh(boundDir, comment)).toEqual(passed(comment));
});

it("显式指定压过当前目录：人在别的仓库，-R、GH_REPO 指绑定仓库放行", async () => {
  const withRepo = ["run", "rerun", "1", "-R", BOUND_REPO];
  expect(await gh(otherDir, withRepo)).toEqual(passed(withRepo));
  expect(await gh(otherDir, RERUN, { GH_REPO: BOUND_REPO })).toEqual(passed(RERUN));
});

it("显式指定压过当前目录：人在绑定仓库，-R、GH_REPO 指别的仓库拦下", async () => {
  expect(await gh(boundDir, ["run", "rerun", "1", "-R", OTHER_REPO])).toEqual(blocked(["不一致", OTHER_REPO]));
  expect(await gh(boundDir, RERUN, { GH_REPO: OTHER_REPO })).toEqual(blocked(["不一致", OTHER_REPO]));
});

it("配了曾用地址时，当前目录远端是它、-R 指向它都放行", async () => {
  const formerRepo = "fake-old-org/fake-repo";
  const env = { ORCA_BOARD_BOUND_REPO_ALIASES: formerRepo };
  const formerDir = await fx.makeDir(remoteConfig("origin", httpsUrl(formerRepo)));
  expect(await gh(formerDir, RERUN, env)).toEqual(passed(RERUN));
  const withRepo = ["run", "rerun", "1", "-R", formerRepo];
  expect(await gh(otherDir, withRepo, env)).toEqual(passed(withRepo));
});

it("多个远端里有别的仓库、insteadOf 把绑定仓库换成别的仓库时拦下", async () => {
  const boundOrigin = remoteConfig("origin", httpsUrl(BOUND_REPO));
  const multi = await fx.makeDir(boundOrigin + remoteConfig("upstream", httpsUrl(OTHER_REPO)));
  expect(await gh(multi, RERUN)).toEqual(blocked(["不一致", OTHER_REPO]));
  const rewritten = await fx.makeDir(boundOrigin + rewriteConfig("insteadOf", BOUND_REPO, OTHER_REPO));
  expect(await gh(rewritten, RERUN)).toEqual(blocked(["不一致", OTHER_REPO]));
});

it("GIT_DIR 指到别的仓库时拦下：人在非 git 目录、人在绑定仓库里都一样", async () => {
  const env = { GIT_DIR: join(otherDir, ".git") };
  expect(await gh(plainDir, RERUN, env)).toEqual(blocked(["不一致", OTHER_REPO]));
  expect(await gh(boundDir, RERUN, env)).toEqual(blocked(["不一致", OTHER_REPO]));
});

it("绑定配置写坏、真 git 不可用时不放行", async () => {
  expect(await gh(boundDir, RERUN, { ORCA_BOARD_BOUND_REPO_ALIASES: "fake-old-org/fake-repo,not-a-repo" })).toEqual(blocked(["ORCA_BOARD_BOUND_REPO_ALIASES", "not-a-repo"]));
  expect(await gh(boundDir, RERUN, { ORCA_BOARD_BOUND_REPO: "not-a-repo" })).toEqual(blocked(["not-a-repo"]));
  expect(await gh(boundDir, RERUN, { ORCA_BOARD_REAL_GIT: join(plainDir, "no-such-git") })).toEqual(blocked(["ORCA_BOARD_REAL_GIT", "拒绝放行"]));
});

it("不认识的子命令、不认识的参数拦下，理由点出是哪个", async () => {
  expect(await gh(boundDir, ["foo", "bar"])).toEqual(blocked(["未识别的 gh 子命令", "foo"]));
  expect(await gh(boundDir, ["run", "rerun", "123", "--bogus"])).toEqual(blocked(["未识别的子命令参数", "--bogus"]));
});

it("正文带密钥或私人词时拦下且不回显，当前目录的 .gitleaksignore 盖住所有行也没用", async () => {
  const token = buildFakeGitHubToken();
  const ignoreLines = [...Array(50).keys()].flatMap((line) => [
    `:github-pat:${String(line + 1)}`,
    `:fake-private-host:${String(line + 1)}`,
  ]);
  const ignoringDir = await fx.makeDir(remoteConfig("origin", httpsUrl(BOUND_REPO)));
  await writeFile(join(ignoringDir, ".gitleaksignore"), ignoreLines.join("\n"), "utf8");

  const tokenRun = await gh(ignoringDir, ["pr", "comment", "1", "--body", `token=${token}`]);
  expect(tokenRun).toEqual(blocked(["已拦下 gh pr comment：", "github-pat"], [token]));
  const privateRun = await gh(ignoringDir, ["issue", "create", "--title", "t", "--body", "部署在 fake-host-alpha-88 上"]);
  expect(privateRun).toEqual(blocked(["已拦下 gh issue create：", "fake-private-host"], ["fake-host-alpha-88"]));
});

it("引用文件（按当前目录找）、管道输入、--fill 指定分支的提交说明都真的查了", async () => {
  const token = buildFakeGitHubToken();
  const repo = await fx.makeDir(remoteConfig("origin", httpsUrl(BOUND_REPO)));
  await writeFile(join(repo, "secret.md"), `token=${token}\n`, "utf8");
  expect(await gh(repo, ["issue", "comment", "1", "--body-file", "secret.md"])).toEqual(
    blocked(["github-pat", "引用文件（--body-file，第 1 个） 第 1 行", "\n引用文件（--body-file，第 1 个）：secret.md"], [token]),
  );
  expect(await gh(repo, ["issue", "comment", "1", "--body-file", "-"], {}, `token=${token}`)).toEqual(
    blocked(["github-pat", "标准输入 (-) 第 1 行"], [token]),
  );

  // 带密钥的提交在 main 和 feat 上，人在干净的 old 上：漏传 --base 或 --head 都会查不到它。
  const commit = (fileName: string, message: string): Promise<string> =>
    commitTestFile({ realGitPath: fx.realGitPath, repoDir: repo, env: fx.env, fileName, content: "ok\n", message });
  await commit("a.txt", "clean init");
  await runRealGit(fx.realGitPath, repo, ["branch", "old"], fx.env);
  await commit("b.txt", `feat: ${token}`);
  await runRealGit(fx.realGitPath, repo, ["branch", "feat"], fx.env);
  await runRealGit(fx.realGitPath, repo, ["checkout", "-q", "old"], fx.env);
  expect(await gh(repo, ["pr", "create", "--fill", "--base", "old", "--head", "feat"])).toEqual(
    blocked(["github-pat", "--fill 提交说明"], [token]),
  );
});

it("平常机器上（没设 git 隔离变量）一样核对远端、一样查文字", async () => {
  expect(await gh(otherDir, RERUN, WITHOUT_GIT_ISOLATION)).toEqual(blocked(["不一致", "绑定", OTHER_REPO]));
  expect(await gh(boundDir, RERUN, WITHOUT_GIT_ISOLATION)).toEqual(passed(RERUN));
  const leaking = ["issue", "comment", "23", "--body", "含 fake-private-codename-xyz99"];
  expect(await gh(boundDir, leaking, WITHOUT_GIT_ISOLATION)).toEqual(
    blocked(["fake-private-codename"], ["fake-private-codename-xyz99"]),
  );
});

it("没设绑定仓库时不核对远端；标准输入、参数、当前目录和环境变量原样交给真 gh，退出码跟它一致", async () => {
  const receivedPath = join(fx.tempDir, "received");
  const stdinGh = join(fx.tempDir, "stdin-gh");
  await writeExecutableScript(
    stdinGh,
    `#!/usr/bin/env bash\n{ printf '%s\\n' "$PWD" "$GH_CONFIG_DIR" "$@"; cat; } > "${receivedPath}"\nexit "$FAKE_GH_EXIT"\n`,
  );
  const body = "干净的管道正文\n\n  末尾没有换行";
  const args = ["pr", "comment", "9", "--body-file", "-"];
  for (const exitCode of [0, 23]) {
    const env = {
      ...WITHOUT_GIT_ISOLATION,
      ORCA_BOARD_BOUND_REPO: undefined,
      ORCA_BOARD_REAL_GH: stdinGh,
      GH_CONFIG_DIR: "/fake/gh-config",
      FAKE_GH_EXIT: String(exitCode),
    };
    expect(await gh(otherDir, args, env, body)).toEqual({ code: exitCode, stdout: "", stderr: "", calls: [] });
    expect(await readFile(receivedPath, "utf8")).toBe([otherDir, "/fake/gh-config", ...args, body].join("\n"));
  }
});

it("替身套替身超过上限、真 gh 不可用时不调真 gh；真 gh 被信号杀掉时退 128", async () => {
  const tooDeep = await gh(boundDir, RERUN, { ORCA_BOARD_GH_DEPTH: "4" });
  expect(tooDeep).toEqual({ code: 1, stdout: "", stderr: textWith(["递归"]), calls: [] });
  const missingGh = await gh(boundDir, RERUN, { ORCA_BOARD_REAL_GH: join(plainDir, "no-such-gh") });
  expect(missingGh).toEqual({ code: 127, stdout: "", stderr: textWith(["ORCA_BOARD_REAL_GH"]), calls: [] });
  const killedGh = join(fx.tempDir, "killed-gh");
  await writeExecutableScript(killedGh, "#!/usr/bin/env bash\nkill -KILL $$\n");
  expect((await gh(boundDir, RERUN, { ORCA_BOARD_REAL_GH: killedGh })).code).toBe(128);
});

it("没绑定、没指定真 git、PATH 里也没有 git 时：照样查文字，不发文字的照常交给真 gh", async () => {
  const env = {
    ...WITHOUT_GIT_ISOLATION,
    ORCA_BOARD_BOUND_REPO: undefined,
    ORCA_BOARD_REAL_GIT: undefined,
    PATH: [dirname(shimBin), dirname(realGh), fx.toolBinDir].join(delimiter),
  };
  const leaking = await gh(plainDir, ["issue", "comment", "23", "--body", "含 fake-private-codename-xyz99"], env);
  expect(leaking).toEqual(blocked(["fake-private-codename"], ["fake-private-codename-xyz99"]));
  const view = ["issue", "view", "23"];
  expect(await gh(plainDir, view, env)).toEqual(passed(view));
  expect(await gh(plainDir, RERUN, { ...env, ORCA_BOARD_BOUND_REPO: BOUND_REPO })).toEqual(passed(RERUN));
});

it("本机 PATH 里已有 gh 替身时，隔离工具目录不会把它带进来", async () => {
  const isolated = await createIsolatedToolBin({
    dir: join(fx.tempDir, "isolated-from-polluted-host"),
    hostEnv: { PATH: [dirname(shimBin), process.env["PATH"]].join(delimiter) },
    includeGitleaks: true,
  });
  const tools = await readdir(isolated.binDir);
  // 该有的工具都在，才说明目录真的建好了，不是空的。
  expect(tools).toEqual(expect.arrayContaining(["bash", "env", "dirname", "readlink", "cat", "node", "gitleaks"]));
  expect(tools).not.toContain("gh");
});
