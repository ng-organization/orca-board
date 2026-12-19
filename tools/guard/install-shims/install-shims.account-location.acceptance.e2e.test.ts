// #279 验收预写：第 1 条（安装程序不传 --install-dir 时真装到账号级新位置）、第 2 条（新装的替身只用新位置）。
// 安全：每次调安装程序前，HOME 和四个 XDG 目录都显式指到 mkdtemp 建的临时目录，并先断言算出来的 HOME、
// XDG 数据目录都在临时根下面、不在系统账号家目录下面，不满足就直接失败、不调安装程序。
// 推送只推到临时目录里的裸库。第 1 条里 XDG_DATA_HOME 没设、设成相对路径这两种按安全要求不跑真安装，
// 由 packages/host-runtime/src/paths/data-locations.shims-install-dir.acceptance.test.ts 覆盖算法。
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveEffectiveHomeDir, resolveXdgDataHome } from "@orca-board/host-runtime";
import {
  INSTALL_SHIMS_SCRIPT,
  createInstallerFixture,
  type InstallerFixture,
} from "./install-shims-test-fixture.ts";
import { buildFakeGitHubToken, runRealGit, spawnCommand } from "../../testing/fixtures/guard-runner.ts";

interface Account {
  readonly root: string;
  readonly home: string;
  readonly xdgData: string;
  readonly env: Readonly<Record<string, string>>;
}

let fx: InstallerFixture;

beforeEach(async () => {
  fx = await createInstallerFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

function isSameOrInside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function createAccount(
  extraEnv: (root: string) => Readonly<Record<string, string>> = () => ({}),
): Promise<Account> {
  const root = await mkdtemp(join(fx.tempDir, "account-"));
  const dirs = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
  };
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
  return {
    root,
    home: dirs.HOME,
    xdgData: dirs.XDG_DATA_HOME,
    env: {
      PATH: fx.toolBinDir,
      ...dirs,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...extraEnv(root),
    },
  };
}

/** 调安装程序前的安全闸：算出来的 HOME、XDG 数据目录和传给安装程序的目录都在临时根下、不在系统账号家目录下。 */
function assertSafeToRunInstaller(account: Account, extraArgs: readonly string[]): void {
  const systemHome = realpathSync(userInfo().homedir);
  const tempRoot = realpathSync(tmpdir());
  const realRoot = realpathSync(account.root);
  const checked = [
    resolveEffectiveHomeDir(account.env),
    resolveXdgDataHome({ env: account.env }),
    ...["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"].map((k) => account.env[k] ?? ""),
  ];
  for (let i = 1; i < extraArgs.length; i += 1) {
    if (extraArgs[i - 1]?.endsWith("-dir") === true) checked.push(resolve(account.root, extraArgs[i] ?? ""));
  }
  const unsafe = checked.filter(
    (p) => !isAbsolute(p) || !isSameOrInside(p, account.root) || isSameOrInside(p, systemHome),
  );
  if (unsafe.length > 0 || !isSameOrInside(realRoot, tempRoot) || isSameOrInside(realRoot, systemHome)) {
    throw new Error(`安全闸：这些路径不在临时根下或落在系统账号家目录里，不调安装程序：${unsafe.join("、")}`);
  }
}

async function runInstaller(
  account: Account,
  extraArgs: readonly string[] = [],
): Promise<{ readonly code: number | null; readonly output: string }> {
  assertSafeToRunInstaller(account, extraArgs);
  const res = await spawnCommand({
    bin: process.execPath,
    args: [
      INSTALL_SHIMS_SCRIPT,
      "--real-git", fx.realGitPath,
      "--real-gh", fx.realGhPath,
      "--node-bin", process.execPath,
      "--gitleaks-bin", fx.gitleaksPath,
      "--bash-bin", fx.bashPath,
      "--private-config", fx.privateConfigPath,
      ...extraArgs,
    ],
    cwd: account.root,
    env: account.env,
  });
  return { code: res.code, output: `${res.stdout}\n${res.stderr}` };
}

/** 文本里按目录边界写到 dir 本身或它下面的行（`dir-兄弟目录` 不算）。 */
function linesReferencing(text: string, dir: string): string[] {
  const re = new RegExp(`${escapeRegExp(dir)}(?=$|[/'"\\s:;)>,])`, "u");
  return text.split("\n").filter((line) => re.test(line));
}

function pushWithShim(gitShim: string, account: Account): ReturnType<typeof spawnCommand> {
  return spawnCommand({
    bin: gitShim,
    args: ["push", "origin", "main"],
    cwd: fx.localRepo,
    env: { ...account.env, PATH: [join(account.home, ".local", "bin"), fx.toolBinDir].join(delimiter) },
  });
}

async function resetLocalTo(sha: string): Promise<void> {
  const env = { PATH: fx.toolBinDir, HOME: join(fx.tempDir, "setup-home"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  await runRealGit(fx.realGitPath, fx.localRepo, ["reset", "-q", "--hard", sha], env);
}

async function seedOrcaData(account: Account): Promise<string> {
  const orcaDataDir = join(account.xdgData, "orca-board");
  await mkdir(join(orcaDataDir, "backups"), { recursive: true });
  await writeFile(join(orcaDataDir, "orca-board.sqlite"), "fake orca db\n", "utf8");
  await writeFile(join(orcaDataDir, "backups", "orca-board-2026-12-01.sqlite"), "fake backup\n", "utf8");
  return orcaDataDir;
}

const ORCA_HOME_CASES: readonly {
  readonly name: string;
  readonly extraEnv: (root: string) => Readonly<Record<string, string>>;
}[] = [
  { name: "XDG_DATA_HOME 是临时目录的绝对路径", extraEnv: () => ({}) },
];

for (const item of ORCA_HOME_CASES) {
  it(`#279 1 ${item.name}时，不传 --install-dir 真装到 <XDG_DATA_HOME>/orca-board-shims`, async () => {
    const account = await createAccount(item.extraEnv);
    const expectedRoot = join(account.xdgData, "orca-board-shims");

    const res = await runInstaller(account);
    expect(res.code, res.output).toBe(0);
    const currentTarget = await realpath(join(expectedRoot, "current"));
    expect(isSameOrInside(currentTarget, await realpath(join(expectedRoot, "releases")))).toBe(true);
    expect(statSync(currentTarget).isDirectory()).toBe(true);
    const gitLauncher = await readFile(join(account.home, ".local", "bin", "git"), "utf8");
    expect(linesReferencing(gitLauncher, join(expectedRoot, "releases"))).not.toEqual([]);
    expect(existsSync(join(account.xdgData, "orca-board", "shims"))).toBe(false);
    expect(existsSync(join(account.root, "orca-home"))).toBe(false);
  });
}

// 「另设了 ORCA_HOME」原断言（仍装到 <XDG_DATA_HOME>/orca-board-shims、启动文件写 <HOME>/.local/bin、不建 <ORCA_HOME>）已被
// ADR 0028（#925）取代：ADR 0028 强化了隔离规则——测试/隔离运行模式（ORCA_ISOLATED_RUN=1，或 ORCA_HOME 非空）且没显式传
// --bin-dir / --install-dir 时，替身一律跟随 ORCA_HOME：快照装入 <ORCA_HOME>/shims，git / gh 启动文件写到 <ORCA_HOME>/bin，
// 绝不写 <HOME>/.local 或 <XDG_DATA_HOME>/orca-board-shims。Vitest 子进程守卫本就给安装程序注入 ORCA_ISOLATED_RUN=1，这里显式写上，
// 让用例口径与 #925 的 install.packaging.e2e.test.ts 一致、不依赖守卫。
it("#279 1 另设了 ORCA_HOME 时（按 ADR 0028），不传 --bin-dir / --install-dir 真装到 <ORCA_HOME>/shims 与 <ORCA_HOME>/bin", async () => {
  const account = await createAccount((root) => ({ ORCA_ISOLATED_RUN: "1", ORCA_HOME: join(root, "orca-home") }));
  const orcaHome = join(account.root, "orca-home");
  const expectedRoot = join(orcaHome, "shims");

  const res = await runInstaller(account);
  expect(res.code, res.output).toBe(0);
  const currentTarget = await realpath(join(expectedRoot, "current"));
  expect(isSameOrInside(currentTarget, await realpath(join(expectedRoot, "releases")))).toBe(true);
  expect(statSync(currentTarget).isDirectory()).toBe(true);
  const gitLauncher = await readFile(join(orcaHome, "bin", "git"), "utf8");
  expect(linesReferencing(gitLauncher, join(expectedRoot, "releases"))).not.toEqual([]);
  expect(existsSync(join(orcaHome, "bin", "gh"))).toBe(true);
  expect(existsSync(join(account.home, ".local"))).toBe(false);
  expect(existsSync(join(account.xdgData, "orca-board-shims"))).toBe(false);
  expect(existsSync(join(account.xdgData, "orca-board", "shims"))).toBe(false);
});

it("#279 2 新装的替身两个启动文件里写死的路径没有一处在 <XDG 数据目录>/orca-board/ 下；删掉 orca-board/ 后推密钥照样被拦、干净提交照常推上去", async () => {
  const account = await createAccount();
  const orcaDataDir = await seedOrcaData(account);
  const res = await runInstaller(account);
  expect(res.code, res.output).toBe(0);

  const binDir = join(account.home, ".local", "bin");
  for (const name of ["git", "gh"]) {
    const text = await readFile(join(binDir, name), "utf8");
    expect(linesReferencing(text, orcaDataDir), `${name} 启动文件`).toEqual([]);
  }

  const base = await fx.readRemoteMain();
  await fx.commitLocal("secret.txt", `token=${buildFakeGitHubToken()}\n`, "secret");
  const blocked = await pushWithShim(join(binDir, "git"), account);
  expect(blocked.code).not.toBe(0);
  expect(blocked.stderr).toContain("github-pat");
  expect(await fx.readRemoteMain()).toBe(base);

  expect(isSameOrInside(orcaDataDir, account.root)).toBe(true);
  await rm(orcaDataDir, { recursive: true, force: true });
  const blockedAgain = await pushWithShim(join(binDir, "git"), account);
  expect(blockedAgain.code).not.toBe(0);
  expect(blockedAgain.stderr).toContain("github-pat");
  expect(await fx.readRemoteMain()).toBe(base);

  await resetLocalTo(base);
  const cleanSha = await fx.commitLocal("clean.txt", "nothing private here\n", "clean");
  const pushed = await pushWithShim(join(binDir, "git"), account);
  expect(pushed.code, pushed.stderr).toBe(0);
  expect(await fx.readRemoteMain()).toBe(cleanSha);
});

function findStrace(pathValue: string): string | null {
  for (const dir of pathValue.split(delimiter)) {
    const candidate = join(dir, "strace");
    if (isAbsolute(dir) && existsSync(candidate) && (statSync(candidate).mode & 0o111) !== 0) return candidate;
  }
  return null;
}

/** 照 #216 第 7 条 usableStrace 的做法：本机有 strace 且能 ptrace 子进程才用。 */
async function usableStrace(): Promise<string | null> {
  const strace = findStrace(process.env["PATH"] ?? "");
  if (strace === null) return null;
  const probe = await spawnCommand({
    bin: strace,
    args: ["-f", "-qq", "-o", "/dev/null", process.execPath, "-e", "0"],
    cwd: tmpdir(),
    env: { PATH: fx.toolBinDir },
  });
  return probe.code === 0 ? strace : null;
}

function tracedPush(strace: string, account: Account, traceFile: string): ReturnType<typeof spawnCommand> {
  const gitShim = join(account.home, ".local", "bin", "git");
  return spawnCommand({
    bin: strace,
    args: ["-f", "-qq", "-y", "-s", "4096", "-e", "trace=%file,fchdir", "-o", traceFile, "--", gitShim, "push", "origin", "main"],
    cwd: fx.localRepo,
    env: { ...account.env, PATH: [join(account.home, ".local", "bin"), fx.toolBinDir].join(delimiter) },
  });
}

it("#279 2 本机有能用的 strace 时：跟踪替身推送（含所有子进程），没有任何系统调用碰到 <XDG 数据目录>/orca-board/", async () => {
  const strace = await usableStrace();
  if (strace === null) return; // 没有能用的 strace 或 ptrace 用不了：只做上面那条。
  const account = await createAccount();
  const orcaDataDir = await seedOrcaData(account);
  const res = await runInstaller(account);
  expect(res.code, res.output).toBe(0);
  const traceDir = await mkdtemp(join(fx.tempDir, "trace-"));

  const base = await fx.readRemoteMain();
  await fx.commitLocal("secret.txt", `token=${buildFakeGitHubToken()}\n`, "secret");
  const blocked = await tracedPush(strace, account, join(traceDir, "blocked"));
  expect(blocked.code).not.toBe(0);
  expect(blocked.stderr).toContain("github-pat");

  await resetLocalTo(base);
  const cleanSha = await fx.commitLocal("clean.txt", "nothing private here\n", "clean");
  const pushed = await tracedPush(strace, account, join(traceDir, "clean"));
  expect(pushed.code, pushed.stderr).toBe(0);
  expect(await fx.readRemoteMain()).toBe(cleanSha);

  const touched: string[] = [];
  for (const name of await readdir(traceDir)) {
    touched.push(...linesReferencing(await readFile(join(traceDir, name), "utf8"), orcaDataDir));
  }
  expect(touched.slice(0, 20)).toEqual([]);
});
