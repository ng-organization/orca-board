import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { captureReadOnlyGitText, extractGitRangeContent } from "@orca-board/leak-scan";
import { GIT_GUARD_DENIED_ENV_KEYS } from "@orca-board/outbound-args";
import { buildFakeGitHubToken, runRealGit, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  createInstalledShimFixture,
  echoedArgs,
  listRefs,
  refusalProblems,
  runGitCommand,
  writeEchoProgram,
  type InstalledShimFixture,
} from "./git-push-shim-test-fixture.ts";

let fx: InstalledShimFixture;

beforeEach(async () => {
  fx = await createInstalledShimFixture();
});

afterEach(async () => {
  await fx.installer.cleanup();
});

it("装好的替身放行干净推送，拦下分两次提交拼成的跨行 curl 鉴权头，也拦下带 NUL 的二进制文件里的密钥", async () => {
  const fakeBearer = ["mySuper", "SecretToken", "1234567890", "abcd"].join("");
  const skeleton = [
    "curl https://example.com \\",
    "  -X POST \\",
    '  -H "Accept: application/json" \\',
  ].join("\n");
  // PATH 里只有替身：真 git、node、bash 都得靠启动脚本里写死的绝对路径。
  const env = { PATH: fx.installer.binDir };
  const cleanSha = await fx.installer.commitLocal("req.sh", `${skeleton}\n`, "clean curl skeleton");
  const clean = await runGitCommand(fx, ["push", "origin", "main", "HEAD:refs/heads/copy"], { env });
  expect(clean.code, clean.stderr).toBe(0);
  for (const ref of ["refs/heads/main", "refs/heads/copy"]) {
    expect(await listRefs(fx)).toContain(`${cleanSha} commit\t${ref}`);
  }

  await fx.installer.commitLocal(
    "req.sh",
    `${skeleton}\n  -H "Authorization: Bearer ${fakeBearer}"\n`,
    "append bearer header",
  );
  const split = await runGitCommand(fx, ["push", "origin", "main"], { env });
  expect(refusalProblems(split, ["curl-auth-header"], [fakeBearer])).toEqual([]);

  const git = (args: readonly string[]): Promise<string> =>
    runRealGit(fx.realGitPath, fx.localRepo, args, fx.baseEnv);
  await git(["reset", "-q", "--hard", cleanSha]);
  const fakeToken = buildFakeGitHubToken();
  await writeFile(
    join(fx.localRepo, "fixture.bin"),
    Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from(`token=${fakeToken}\n`, "utf8")]),
  );
  await git(["add", "fixture.bin"]);
  await git(["commit", "-q", "-m", "add bin"]);
  const binary = await runGitCommand(fx, ["push", "origin", "main"]);
  expect(refusalProblems(binary, ["github-pat"], [fakeToken])).toEqual([]);
});

it("装好的替身：push 以外的子命令也送去检查，危险环境变量点名拒绝，不悄悄丢掉", async () => {
  const fakeToken = buildFakeGitHubToken();
  await fx.installer.commitLocal("secret.txt", `token=${fakeToken}\n`, "add secret");
  await runRealGit(fx.realGitPath, fx.localRepo, ["config", "alias.rp", "push"], fx.baseEnv);

  const alias = await runGitCommand(fx, ["rp", "origin", "main"]);
  expect(refusalProblems(alias, ["github-pat"], [fakeToken])).toEqual([]);
  const sendPack = await runGitCommand(fx, ["send-pack", fx.remoteRepo, "HEAD:refs/heads/main"]);
  expect(refusalProblems(sendPack, ["已拦下", "send-pack"])).toEqual([]);
  const gitDir = await runGitCommand(fx, ["status"], { env: { GIT_DIR: join(fx.localRepo, ".git") } });
  expect(refusalProblems(gitDir, ["环境变量（GIT_DIR）"])).toEqual([]);
  const editor = await runGitCommand(fx, ["rebase", "-q", "-i", "HEAD~1"], {
    env: { TERM: "dumb", GIT_SEQUENCE_EDITOR: "/usr/bin/tee -a" },
    stdin: "exec git push -q origin HEAD:refs/heads/main\n",
  });
  expect(refusalProblems(editor, ["环境变量（GIT_SEQUENCE_EDITOR）"])).toEqual([]);
});

it("装好的启动脚本把参数、标准输入、退出码原样传递：快速通道交给真 git，其余交给检查程序，危险变量一个不少", async () => {
  // 只把启动脚本里写死的 node 和真 git 换成会照实打印的脚本，别的一字不动。
  const echo = join(fx.installer.tempDir, "echo-program");
  await writeEchoProgram(echo);
  const node = join(fx.installer.installDir, "runtime", "node");
  const source = await readFile(fx.shimGit, "utf8");
  expect(source).toContain(`exec '${node}' `);
  const launcher = join(fx.installer.tempDir, "echo-launcher");
  await writeExecutableScript(
    launcher,
    source.replaceAll(`'${node}'`, `'${echo}'`).replaceAll(`'${fx.realGitPath}'`, `'${echo}'`),
  );
  const run = (args: readonly string[], env = {}): ReturnType<typeof runGitCommand> =>
    runGitCommand(fx, args, { bin: launcher, env, stdin: "一行 输入\n" });

  const fastArgs = ["-C", fx.localRepo, "rev-parse", "--verify", "a b", ""];
  const fast = await run(fastArgs, { SOME_UNRELATED_SECRET: "x" });
  expect(fast.code, fast.stderr).toBe(7);
  expect(echoedArgs(fast)).toEqual(fastArgs);
  expect(fast.stdout).toContain("STDIN:一行 输入");
  expect(fast.stdout).toMatch(/^ORCA_BOARD_GIT_DEPTH=1$/mu);
  expect(fast.stdout).not.toContain("SOME_UNRELATED_SECRET");

  const risky = [...GIT_GUARD_DENIED_ENV_KEYS, "EDITOR", "VISUAL", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"];
  const checkedArgs = ["commit", "-m", "a b", ""];
  const checked = await run(checkedArgs, Object.fromEntries(risky.map((key) => [key, `/kept/${key}`])));
  expect(checked.code, checked.stderr).toBe(7);
  expect(echoedArgs(checked).slice(1)).toEqual(checkedArgs);
  expect(checked.stdout).toContain("STDIN:一行 输入");
  const received = checked.stdout.split("\n");
  expect(risky.filter((key) => !received.includes(`${key}=/kept/${key}`))).toEqual([]);
});

it("装好的替身排在 PATH 首位、环境里没给真 git 路径时，扫描包自己找得到真 git，带 --git-dir 的只读调用照常", async () => {
  expect(fx.baseEnv).not.toHaveProperty("ORCA_BOARD_REAL_GIT");
  const baseSha = await fx.installer.readRemoteMain();
  const headSha = await fx.installer.commitLocal("leak-check.txt", "clean change\n", "clean range");
  const range = await extractGitRangeContent({
    gitBin: "git",
    cwd: fx.localRepo,
    env: fx.baseEnv,
    revArgs: [`${baseSha}..${headSha}`],
  });
  expect(range.ok, range.ok ? "" : range.message).toBe(true);
  const head = await captureReadOnlyGitText(
    "git",
    ["--git-dir", join(fx.localRepo, ".git"), "rev-parse", "HEAD"],
    fx.installer.tempDir,
    fx.baseEnv,
  );
  expect(head.stdout.trim(), head.stderr).toBe(headSha);
});
