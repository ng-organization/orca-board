// 真装好的替身拦什么、放什么。整个文件共用一次安装：用安装命令从一份假的主检出装到临时账号的默认位置，
// 装完把主检出弄坏、把 orca-board/ 数据目录整个删掉。下面每条都在这个状态下跑，所以同时证明替身不依赖这两处。
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { parseJson } from "@orca-board/contract";
import { buildFakeGitHubToken, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { removeReadOnlyTree } from "../../testing/fixtures/writable-tree-cleanup.ts";
import { CHECK_GIT_PUSH_SCRIPT } from "../git-push/git-push-test-fixture.ts";
import {
  PASS_ENV,
  QUOTE,
  conversationPathLeaks,
  plantOwnerQuoteHome,
  readPassCode,
  type OwnerQuoteHome,
} from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { listCacheFiles } from "../owner-quote/owner-quote-test-fixture.ts";
import {
  breakCheckoutWithMissingDep,
  createFakeMainCheckout,
  createInstallerFixture,
  type InstallerFixture,
} from "./install-shims-test-fixture.ts";
import {
  NO_SHIM_ENV,
  createPushRepo,
  createShimAccount,
  dumpShimEnvLine,
  findUsableStrace,
  installObservedGh,
  linesReferencing,
  pushMain,
  runInstallerCli,
  seedOldInstall,
  snapshotTree,
  writePrivateConfig,
  type ShimAccount,
} from "./installed-shims-test-fixture.ts";
import { computeSnapshotDigest, verifySnapshotReadonlyPermissions } from "./shim-integrity.ts";

type RunEnv = Readonly<Record<string, string>>;

let fx: InstallerFixture;
let account: ShimAccount;
let observedGh: Awaited<ReturnType<typeof installObservedGh>>;
let install: Awaited<ReturnType<typeof runInstallerCli>>;
let reinstall: Awaited<ReturnType<typeof runInstallerCli>>;
let oldRoot: string;
let checkout: string;
let gitShim: string;
let ghShim: string;
let newRoot: string;
let orcaDataBefore: Record<string, string>;
let orcaDataAfter: Record<string, string>;
/**
 * 调用替身时的环境：PATH 只有替身目录，HOME 是空的，XDG 和 GIT_CONFIG_* 一个都不设（平常机器就是这样）；调用方自己的 ORCA_BOARD_* 全是坏的，
 * 只有启动文件里写死的那些真的传下去才跑得通。 */
let runEnv: RunEnv;

beforeAll(async () => {
  fx = await createInstallerFixture();
  account = await createShimAccount(fx);
  observedGh = await installObservedGh(fx);
  const seeded = await seedOldInstall(account);
  oldRoot = seeded.oldRoot;
  gitShim = join(seeded.defaultBinDir, "git");
  ghShim = join(seeded.defaultBinDir, "gh");
  newRoot = join(account.xdgData, "orca-board-shims");
  orcaDataBefore = await snapshotTree(account.orcaDataDir);
  await writePrivateConfig(join(account.xdgConfig, "orca-board", "gitleaks-private.toml"));
  checkout = join(fx.tempDir, "fake-main-checkout");
  await createFakeMainCheckout(checkout);
});

// 两次安装各占一个钩子，时限分开算
beforeAll(async () => {
  install = await runInstallerCli(fx, account, ["--source-root", checkout]);
});

beforeAll(async () => {
  reinstall = await runInstallerCli(fx, account, ["--source-root", checkout]);
  orcaDataAfter = await snapshotTree(account.orcaDataDir);
  await removeReadOnlyTree(account.orcaDataDir, "orca-board");
  await breakCheckoutWithMissingDep(checkout);
  const emptyHome = join(fx.tempDir, "empty-home");
  await mkdir(emptyHome);
  const pinned = ["SHIM_VERSION", "SHIM_DIGEST", "GIT_SHIM", "GH_SHIM", "REAL_GIT", "REAL_GH", "NODE_BIN", "GITLEAKS_BIN", "PRIVATE_GITLEAKS"];
  runEnv = {
    PATH: dirname(gitShim),
    HOME: emptyHome,
    ...Object.fromEntries(pinned.map((name) => [`ORCA_BOARD_${name}`, "/caller-given/missing"])),
  };
});

afterAll(async () => {
  await fx.cleanup();
});

function runGhShim(args: readonly string[], env: RunEnv = runEnv): ReturnType<typeof spawnCommand> {
  return spawnCommand({ bin: ghShim, args, cwd: fx.tempDir, env });
}

it("不传目录参数时装到账号级默认位置，启动文件写死新快照；旧的 shims/ 迁走并说明，再装一次不再提；旁边 orca 的数据原样", async () => {
  expect(install.code, install.stderr).toBe(0);
  expect(reinstall.code, reinstall.stderr).toBe(0);
  expect(reinstall.stdout).toContain("已安装防泄露替身");
  expect(reinstall.stdout + reinstall.stderr).not.toMatch(/旧位置|迁/u);
  // 假主检出不是 git 仓库，版本带 nogit：装的确实是 --source-root 给的那份
  expect(install.stdout).toMatch(/已安装防泄露替身（版本：nogit-[0-9a-f]{8}）/u);
  expect(install.stdout).toContain(`${newRoot}/runtime/node ${newRoot}/current/owner-quote.mjs update`);
  expect(install.stdout).toMatch(new RegExp(`${oldRoot}，.*${newRoot}，.*已清掉`, "u"));
  const withoutOldShims = Object.entries(orcaDataBefore).filter(([rel]) => rel !== "shims" && !rel.startsWith("shims/"));
  expect(orcaDataAfter).toEqual(Object.fromEntries(withoutOldShims));

  const git = await readFile(gitShim, "utf8");
  const gh = await readFile(ghShim, "utf8");
  const releaseDir = await realpath(join(newRoot, "current"));
  expect(dirname(releaseDir)).toBe(await realpath(join(newRoot, "releases")));
  const digest = /ORCA_BOARD_SHIM_DIGEST='([0-9a-f]{64})'/u.exec(git)?.[1];
  expect(await computeSnapshotDigest(releaseDir)).toMatchObject({ ok: true, digest });
  expect(await verifySnapshotReadonlyPermissions(releaseDir)).toBe(true);
  // 同机别的账号能改写启动文件或快照，就绕过了全部检查
  const modeOf = (path: string): string => (statSync(path).mode & 0o7777).toString(8);
  expect([gitShim, ghShim, newRoot, join(newRoot, "releases")].map(modeOf)).toEqual(["755", "755", "755", "755"]);
  // 这两个目录的权限跟着安装时的 umask 走，只要求别的账号不能往里换文件
  for (const dir of [dirname(gitShim), join(newRoot, "runtime")]) expect(statSync(dir).mode & 0o002, dir).toBe(0);
  const snapshot = [releaseDir, ...(await readdir(releaseDir, { recursive: true })).map((rel) => join(releaseDir, rel))];
  expect(snapshot).toContain(join(releaseDir, "check-git-push.mjs"));
  for (const path of snapshot) expect(["444", "555"], path).toContain(modeOf(path));
  for (const [text, entry] of [[git, "check-git-push.mjs"], [gh, "check-outbound-github.mjs"]] as const) {
    expect(text.startsWith(`#!${fx.bashPath}\n`)).toBe(true);
    expect(text).toContain(`ORCA_BOARD_SHIM_DIGEST='${String(digest)}'`);
    expect(text).toContain(`exec '${newRoot}/runtime/node' '${releaseDir}/${entry}' "$@"`);
    expect(linesReferencing(text, account.orcaDataDir)).toEqual([]);
  }
});

it("不推送的 git 命令：免检直接放行的和经检查脚本转交的，都用写死的真 git，输出和退出码原样", async () => {
  const repo = await createPushRepo(fx);
  const run = (args: readonly string[]): ReturnType<typeof spawnCommand> =>
    spawnCommand({ bin: gitShim, args, cwd: repo.localRepo, env: runEnv });
  expect((await run(["--version"])).stdout).toMatch(/^git version\b/iu);
  expect(await run(["rev-parse", "--verify", "HEAD"])).toEqual({ code: 0, stdout: `${await repo.remoteMain()}\n`, stderr: "" });
  expect(await run(["log", "-1", "--format=%s"])).toEqual({ code: 0, stdout: "init\n", stderr: "" });
  expect((await run(["rev-parse", "--verify", "no-such-ref"])).code).toBe(128);
});

it("git 推送：干净提交推得上去；密钥、私人词，以及 --attr-source 后面的 push，都拦下且远端不变", async () => {
  const repo = await createPushRepo(fx);
  const cleanSha = await repo.commitOnRemoteMain("nothing private here\n");
  const clean = await pushMain(gitShim, repo, runEnv);
  expect(clean.code, clean.stderr).toBe(0);
  expect(await repo.remoteMain()).toBe(cleanSha);

  const token = buildFakeGitHubToken();
  await repo.commitOnRemoteMain(`token=${token}\n`);
  const secret = await pushMain(gitShim, repo, runEnv);
  expect(secret.code).not.toBe(0);
  expect(secret.stderr).toContain("github-pat");
  expect(secret.stdout + secret.stderr).not.toContain(token);
  expect(await repo.remoteMain()).toBe(cleanSha);

  await repo.commitOnRemoteMain("主机 fake-host-alpha-88\n");
  for (const globalArgs of [[], ["--attr-source", "HEAD"]]) {
    const blocked = await pushMain(gitShim, repo, runEnv, globalArgs);
    expect(blocked.code).not.toBe(0);
    expect(blocked.stderr).toContain("fake-private-host");
    expect(await repo.remoteMain()).toBe(cleanSha);
  }
});

it("gh：只读命令和干净评论原样交给真 gh；正文带密钥或私人词时退出码 1，真 gh 一次都没被调用", async () => {
  const before = (await observedGh.calls()).length;
  const view = ["issue", "view", "61"];
  const comment = ["issue", "comment", "61", "--body", "干净 评论\n第二行"];
  for (const args of [view, comment]) {
    const passed = await runGhShim(args);
    expect(passed.code, passed.stderr).toBe(0);
    expect(passed.stdout).toBe("REAL_GH_OK");
  }
  const token = buildFakeGitHubToken();
  for (const [body, rule] of [[`含 ${token}`, "github-pat"], ["主机 fake-host-alpha-88", "fake-private-host"]] as const) {
    const blocked = await runGhShim(["issue", "comment", "61", "--body", body]);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain(rule);
    expect(blocked.stdout + blocked.stderr).not.toContain(token);
  }
  expect((await observedGh.calls()).slice(before)).toEqual([view, comment]);
});

it("真命令的退出码原样带回来；正文从标准输入给 gh 时原样交到，带密钥照样拦下", async () => {
  const before = (await observedGh.calls()).length;
  const repo = await createPushRepo(fx);
  const badLog = await spawnCommand({ bin: gitShim, args: ["log", "no-such-ref"], cwd: repo.localRepo, env: runEnv });
  expect(badLog.code).toBe(128);
  const close = ["issue", "close", "61"];
  expect((await runGhShim(close)).code).toBe(7);

  const fromStdin = ["issue", "comment", "61", "--body-file", "-"];
  const send = (stdin: string): ReturnType<typeof spawnCommand> =>
    spawnCommand({ bin: ghShim, args: fromStdin, cwd: fx.tempDir, env: runEnv, stdin });
  const body = "第一行\n  第二行，结尾带换行\n";
  const passed = await send(body);
  expect(passed.code, passed.stderr).toBe(0);
  expect(await observedGh.stdinSeen()).toBe(body);
  const token = buildFakeGitHubToken();
  const blocked = await send(`含 ${token}\n`);
  expect(blocked.code).toBe(1);
  expect(blocked.stderr).toContain("github-pat");
  expect(blocked.stdout + blocked.stderr).not.toContain(token);
  expect((await observedGh.calls()).slice(before)).toEqual([close, fromStdin]);
});

it("深度变量：塞进去的命令不会被执行，负数不放行，git 和 gh 都报非法深度", async () => {
  const before = (await observedGh.calls()).length;
  const marker = join(fx.tempDir, "arith-pwned.txt");
  for (const depth of [`skip_next[$(echo PWNED > "${marker}")0]`, "-999999"]) {
    const git = await spawnCommand({ bin: gitShim, args: ["--version"], cwd: fx.tempDir, env: { ...runEnv, ORCA_BOARD_GIT_DEPTH: depth } });
    expect(git.code).toBe(1);
    expect(git.stderr).toContain("非法的递归深度");
    expect(git.stdout).toBe("");
  }
  expect(existsSync(marker)).toBe(false);
  const gh = await runGhShim(["issue", "view", "61"], { ...runEnv, ORCA_BOARD_GH_DEPTH: "-999999" });
  expect(gh.code).toBe(1);
  expect(gh.stderr).toContain("非法的递归深度");
  expect((await observedGh.calls()).length).toBe(before);
});

it("仓库自己的 pre-push 钩子照跑（里面能再跑仓库的 .ts 检查脚本）、报错就不推，远端名、地址和引用列表原样传给它；-C、--force 和推到别的分支名照给的参数办；快照摘要和版本变量不漏进钩子，也不漏进真 gh", async () => {
  const repo = await createPushRepo(fx);
  const base = await repo.remoteMain();
  const hookEnv = join(dirname(repo.localRepo), "hook-env");
  const hookInput = join(dirname(repo.localRepo), "hook-input");
  const recordInput = `printf '%s\\n' "$@" > '${hookInput}'\nwhile read -r line; do printf '%s\\n' "$line" >> '${hookInput}'; done`;
  const hookPath = join(repo.localRepo, ".git", "hooks", "pre-push");
  const writeHook = (exitCode: number): Promise<void> =>
    writeExecutableScript(hookPath, `#!${fx.bashPath}\n${dumpShimEnvLine(hookEnv)}\n${recordInput}\n'${process.execPath}' '${CHECK_GIT_PUSH_SCRIPT}' --version || exit 9\nexit ${String(exitCode)}\n`);

  const sha = await repo.commitOnRemoteMain("clean\n");
  await writeHook(3);
  expect((await pushMain(gitShim, repo, runEnv)).code).not.toBe(0);
  expect(await repo.remoteMain()).toBe(base);
  expect(await readFile(hookEnv, "utf8")).toBe(NO_SHIM_ENV);
  expect(await readFile(hookInput, "utf8")).toBe(`origin\n${repo.remoteRepo}\nrefs/heads/main ${sha} refs/heads/main ${base}\n`);

  await writeHook(0);
  // 从仓库外面用 -C 推：全局参数也要一起传下去
  const push = (args: readonly string[]): ReturnType<typeof spawnCommand> =>
    spawnCommand({ bin: gitShim, args: ["-C", repo.localRepo, "push", ...args], cwd: fx.tempDir, env: runEnv });
  const pushed = await push(["origin", "main", "main:refs/heads/side"]);
  expect(pushed.code, pushed.stderr).toBe(0);
  expect(await repo.remoteMain()).toBe(sha);
  const forced = await push(["--force", "origin", `${base}:refs/heads/main`]);
  expect(forced.code, forced.stderr).toBe(0);
  expect(await repo.remoteMain()).toBe(base);
  expect(await readFile(join(repo.remoteRepo, "refs", "heads", "side"), "utf8")).toBe(`${sha}\n`);

  expect((await runGhShim(["issue", "view", "61"])).code).toBe(0);
  expect(await observedGh.shimEnvSeen()).toBe(NO_SHIM_ENV);
});

async function plantQuotes(): Promise<{ readonly home: OwnerQuoteHome; readonly env: RunEnv }> {
  const tempDir = await mkdtemp(join(fx.tempDir, "quotes-"));
  const home = plantOwnerQuoteHome({ tempDir, homeDir: join(tempDir, "home") });
  return { home, env: { ...runEnv, ...home.env } };
}

it("快照自带的 owner-quote.mjs 脱离仓库也能预建原话库；git 推送带原话被拦，带上放行码才推得上去", async () => {
  const { home, env } = await plantQuotes();
  const prebuild = await spawnCommand({
    bin: process.execPath,
    args: [join(newRoot, "current", "owner-quote.mjs"), "update"],
    cwd: fx.tempDir,
    env,
  });
  expect(prebuild.code, prebuild.stderr).toBe(0);
  expect(parseJson(prebuild.stdout.trim(), z.object({ files: z.number() })).files).toBe(2);
  expect(listCacheFiles(home.xdgCacheHome)).not.toEqual([]);

  const repo = await createPushRepo(fx);
  const base = await repo.remoteMain();
  const sha = await repo.commitOnRemoteMain(`${QUOTE.fileLine}\n`);
  const blocked = await pushMain(gitShim, repo, env);
  expect(blocked.code).not.toBe(0);
  expect(await repo.remoteMain()).toBe(base);
  expect(conversationPathLeaks(home, blocked.stderr)).toEqual([]);
  const passed = await pushMain(gitShim, repo, { ...env, [PASS_ENV]: readPassCode(blocked.stderr) });
  expect(passed.code, passed.stderr).toBe(0);
  expect(await repo.remoteMain()).toBe(sha);
});

it("gh 正文带原话被拦，真 gh 零调用；带上放行码才发得出去", async () => {
  const { home, env } = await plantQuotes();
  const before = (await observedGh.calls()).length;
  const args = ["issue", "comment", "321", "--body", `按要求：${QUOTE.ghBody}。`];
  const blocked = await runGhShim(args, env);
  expect(blocked.code).toBe(1);
  expect(conversationPathLeaks(home, blocked.stderr)).toEqual([]);
  expect((await observedGh.calls()).length).toBe(before);
  const passed = await runGhShim(args, { ...env, [PASS_ENV]: readPassCode(blocked.stderr) });
  expect(passed.code, passed.stderr).toBe(0);
  expect((await observedGh.calls()).slice(before)).toEqual([args]);
});

it("跟踪替身推送的全部子进程：没有任何系统调用碰到 orca-board/ 数据目录", async () => {
  const strace = await findUsableStrace(runEnv);
  if (strace === null) {
    // 本机没有 strace 或不让跟踪时测不了；CI 上必须真跑到，不然这条等于没测。
    if (process.env["CI"] !== undefined) throw new Error("CI 上缺能用的 strace");
    return;
  }
  const repo = await createPushRepo(fx);
  await mkdir(account.orcaDataDir);
  await writeFile(join(account.orcaDataDir, "orca-board.sqlite"), "fake orca db\n", "utf8");
  const traceFile = join(fx.tempDir, "push-trace");
  const env = { ...account.env, PATH: [dirname(gitShim), fx.toolBinDir].join(delimiter) };
  const tracedPush = (): ReturnType<typeof spawnCommand> => {
    const args = ["-f", "-qq", "-y", "-s", "4096", "-A", "-e", "trace=%file,fchdir", "-o", traceFile, "--", gitShim, "push", "origin", "main"];
    return spawnCommand({ bin: strace, args, cwd: repo.localRepo, env });
  };
  const sha = await repo.commitOnRemoteMain("nothing private here\n");
  expect((await tracedPush()).code).toBe(0);
  expect(await repo.remoteMain()).toBe(sha);
  await repo.commitOnRemoteMain(`token=${buildFakeGitHubToken()}\n`);
  const blocked = await tracedPush();
  expect(blocked.code).not.toBe(0);
  expect(blocked.stderr).toContain("github-pat");
  expect(await repo.remoteMain()).toBe(sha);

  const trace = await readFile(traceFile, "utf8");
  expect(linesReferencing(trace, newRoot)).not.toEqual([]);
  expect(linesReferencing(trace, account.orcaDataDir).slice(0, 20)).toEqual([]);
});
