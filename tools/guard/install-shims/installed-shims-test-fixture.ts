import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { resolveEffectiveHomeDir, resolveXdgDataHome } from "@orca-board/host-runtime";
import { INSTALL_SHIMS_SCRIPT, type InstallerFixture } from "./install-shims-test-fixture.ts";
import {
  buildFakePrivateConfigToml,
  commitTestFile,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { createGuardRepoPair, readGhCalls, writeRecordingGh } from "../../testing/real-program-guard/guard-workspace.ts";

const ACCOUNT_DIR_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;
const OLD_VERSION = "01d01d00-5eed5eed";

type CommandResult = Awaited<ReturnType<typeof spawnCommand>>;

export interface ShimAccount {
  readonly root: string;
  readonly home: string;
  readonly xdgConfig: string;
  readonly xdgData: string;
  readonly orcaDataDir: string;
  readonly env: Readonly<Record<string, string>>;
}

/** 临时账号：HOME 和四个 XDG 目录都在夹具的临时目录下，安装程序不会碰到本机真的那份。 */
export async function createShimAccount(fx: InstallerFixture): Promise<ShimAccount> {
  const root = await mkdtemp(join(fx.tempDir, "account-"));
  const dirs = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
  };
  await Promise.all(Object.values(dirs).map((dir) => mkdir(dir)));
  return {
    root,
    home: dirs.HOME,
    xdgConfig: dirs.XDG_CONFIG_HOME,
    xdgData: dirs.XDG_DATA_HOME,
    orcaDataDir: join(dirs.XDG_DATA_HOME, "orca-board"),
    env: { PATH: fx.toolBinDir, ...dirs, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  };
}

function isSameOrInside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** 安全闸：安装程序会写到的目录都得在临时账号下、不在系统账号家目录下，不满足就不调安装程序。 */
function assertSafeToRunInstaller(account: ShimAccount, args: readonly string[]): void {
  const systemHome = realpathSync(userInfo().homedir);
  const realRoot = realpathSync(account.root);
  const targets = [
    resolveEffectiveHomeDir(account.env),
    resolveXdgDataHome({ env: account.env }),
    ...ACCOUNT_DIR_KEYS.map((key) => account.env[key] ?? ""),
    ...(account.env["ORCA_HOME"] === undefined ? [] : [account.env["ORCA_HOME"]]),
    ...args.flatMap((arg, i) => (/^--(?:bin|install)-dir$/u.test(arg) ? [resolve(account.root, args[i + 1] ?? "")] : [])),
  ];
  const unsafe = targets.filter(
    (path) => !isAbsolute(path) || !isSameOrInside(path, account.root) || isSameOrInside(path, systemHome),
  );
  if (unsafe.length > 0 || !isSameOrInside(realRoot, realpathSync(tmpdir())) || isSameOrInside(realRoot, systemHome)) {
    throw new Error(`安全闸：这些路径不在临时账号下，不调安装程序：${unsafe.join("、")}`);
  }
}

/**
 * 真跑一次安装命令，环境跟平常机器一样：不设 GIT_CONFIG_* 这类 git 隔离变量。没传的 `--node-bin`、`--private-config` 由安装程序自己定；
 * `findBash` 时连 `--bash-bin` 也不传。
 */
export async function runInstallerCli(
  fx: InstallerFixture,
  account: ShimAccount,
  extraArgs: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>>; readonly findBash?: boolean } = {},
): Promise<CommandResult> {
  const env = { ...account.env, ...options.env };
  assertSafeToRunInstaller({ ...account, env }, extraArgs);
  return spawnCommand({
    bin: process.execPath,
    args: [
      INSTALL_SHIMS_SCRIPT,
      "--real-git", fx.realGitPath,
      "--real-gh", fx.realGhPath,
      "--gitleaks-bin", fx.gitleaksPath,
      ...(options.findBash === true ? [] : ["--bash-bin", fx.bashPath]),
      ...extraArgs,
    ],
    cwd: account.root,
    env: { ...env, GIT_CONFIG_GLOBAL: undefined, GIT_CONFIG_NOSYSTEM: undefined },
  });
}

export async function writePrivateConfig(filePath: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, buildFakePrivateConfigToml(), { encoding: "utf8", mode: 0o600 });
}

export interface PushRepo {
  readonly localRepo: string;
  readonly remoteRepo: string;
  /** 从远端当前的 main 重新起一个提交：前一次被拦下的提交不会带到下一次推送里。 */
  readonly commitOnRemoteMain: (content: string) => Promise<string>;
  readonly remoteMain: () => Promise<string>;
}

export async function createPushRepo(fx: InstallerFixture): Promise<PushRepo> {
  const dir = await mkdtemp(join(fx.tempDir, "repo-"));
  const env = { PATH: fx.toolBinDir, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const realGitPath = fx.realGitPath;
  const { localRepo, remoteRepo } = await createGuardRepoPair({ dir, realGitPath, env });
  return {
    localRepo,
    remoteRepo,
    commitOnRemoteMain: async (content) => {
      await runRealGit(realGitPath, localRepo, ["reset", "-q", "--hard", "origin/main"], env);
      return commitTestFile({ realGitPath, repoDir: localRepo, env, fileName: "change.txt", content, message: "change" });
    },
    remoteMain: () => runRealGit(realGitPath, remoteRepo, ["rev-parse", "refs/heads/main"], env),
  };
}

export function pushMain(
  gitShim: string,
  repo: PushRepo,
  env: Readonly<Record<string, string | undefined>>,
  globalArgs: readonly string[] = [],
): Promise<CommandResult> {
  return spawnCommand({ bin: gitShim, args: [...globalArgs, "push", "origin", "main"], cwd: repo.localRepo, env });
}

/**
 * 把夹具里的假 gh 换成会记参数和收到的替身内部变量的：正文从标准输入来（参数末尾是 `-`）就原样记下，
 * `issue close` 退出码固定是 7。只用写死路径的 bash，PATH 里不必有别的命令。
 */
export async function installObservedGh(fx: InstallerFixture): Promise<{
  readonly calls: () => Promise<string[][]>;
  readonly shimEnvSeen: () => Promise<string>;
  readonly stdinSeen: () => Promise<string>;
}> {
  const recorder = join(fx.tempDir, "recording-gh");
  const logPath = join(fx.tempDir, "recorded-gh-calls");
  const envPath = join(fx.tempDir, "recorded-gh-env");
  const stdinPath = join(fx.tempDir, "recorded-gh-stdin");
  await writeRecordingGh({ path: recorder, logPath, stdout: "REAL_GH_OK" });
  await writeExecutableScript(
    fx.realGhPath,
    [
      `#!${fx.bashPath}`,
      dumpShimEnvLine(envPath),
      `if [ "\${!#}" = "-" ]; then IFS= read -r -d '' body || true; printf '%s' "$body" > '${stdinPath}'; fi`,
      `'${fx.bashPath}' '${recorder}' "$@"`,
      'if [ "${1:-} ${2:-}" = "issue close" ]; then exit 7; fi',
      "",
    ].join("\n"),
  );
  return {
    calls: () => readGhCalls(logPath),
    shimEnvSeen: () => readFile(envPath, "utf8"),
    stdinSeen: () => readFile(stdinPath, "utf8"),
  };
}

/** 替身内部变量都没漏过来时，`dumpShimEnvLine` 写出来的内容。 */
export const NO_SHIM_ENV = "DIGEST=无|VERSION=无\n";

export function dumpShimEnvLine(outFile: string): string {
  return `printf 'DIGEST=%s|VERSION=%s\\n' "\${ORCA_BOARD_SHIM_DIGEST-无}" "\${ORCA_BOARD_SHIM_VERSION-无}" > '${outFile}'`;
}

/** 摆一份旧位置的安装，旁边放几样 orca 自己的数据；默认位置的两个启动文件指向它。 */
export async function seedOldInstall(account: ShimAccount): Promise<{ readonly oldRoot: string; readonly defaultBinDir: string }> {
  const oldRoot = join(account.orcaDataDir, "shims");
  const releaseDir = join(oldRoot, "releases", OLD_VERSION);
  await mkdir(releaseDir, { recursive: true });
  await writeFile(join(releaseDir, "check-git-push.mjs"), "// 旧快照\n", { encoding: "utf8", mode: 0o444 });
  await chmod(releaseDir, 0o555);
  await symlink(join("releases", OLD_VERSION), join(oldRoot, "current"));
  await mkdir(join(account.orcaDataDir, "shims.keep"));
  await writeFile(join(account.orcaDataDir, "shims.keep", "keep.txt"), "keep\n", "utf8");
  await writeFile(join(account.orcaDataDir, "shims-notes.txt"), "名字以 shims 开头但不是旧位置\n", "utf8");
  await writeFile(join(account.orcaDataDir, "orca-board.sqlite"), "fake orca db\n", { encoding: "utf8", mode: 0o600 });
  const defaultBinDir = join(account.home, ".local", "bin");
  await mkdir(defaultBinDir, { recursive: true });
  for (const name of ["git", "gh"]) {
    await writeExecutableScript(join(defaultBinDir, name), `#!/bin/sh\nexec node '${releaseDir}/check-git-push.mjs' "$@"\n`);
  }
  return { oldRoot, defaultBinDir };
}

/** 目录树里每样东西的类型、权限和内容哈希（软链只记目标）。 */
export async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of (await readdir(root, { recursive: true })).sort()) {
    const full = join(root, rel);
    const info = await lstat(full);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) out[rel] = `link:${await readlink(full)}`;
    else if (info.isDirectory()) out[rel] = `dir:${mode}`;
    else out[rel] = `file:${mode}:${createHash("sha256").update(await readFile(full)).digest("hex")}`;
  }
  return out;
}

/** 文本里写到 dir 本身或它下面的行（`dir-兄弟目录` 不算）。 */
export function linesReferencing(text: string, dir: string): string[] {
  return text.split("\n").filter((line) => line.split(dir).slice(1).some((rest) => /^(?:$|[/'"\s:;)>,])/u.test(rest)));
}

/** 有 strace 且能跟踪子进程才用。 */
export async function findUsableStrace(env: Readonly<Record<string, string>>): Promise<string | null> {
  const dir = (process.env["PATH"] ?? "").split(delimiter).find((d) => d !== "" && existsSync(join(d, "strace")));
  if (dir === undefined) return null;
  const strace = join(dir, "strace");
  const probe = await spawnCommand({ bin: strace, args: ["-f", "-qq", "-o", "/dev/null", process.execPath, "-e", "0"], cwd: tmpdir(), env });
  return probe.code === 0 ? strace : null;
}
