import { copyFile, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  buildFakePrivateConfigToml,
  commitTestFile,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
} from "../../testing/fixtures/guard-runner.ts";
import {
  createGuardRepoPair,
  createGuardTempDir,
  removeGuardTempDir,
} from "../../testing/fixtures/guard-workspace.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const HOOKS_DIR = join(REPO_ROOT, ".githooks");
const PRE_PUSH_ARGS = ["origin", "https://example.invalid/repo.git"];
export const ZERO_SHA = "0".repeat(40);

type Env = Readonly<Record<string, string | undefined>>;
type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

export interface HooksTestFixture {
  readonly tempDir: string;
  readonly toolBinDir: string;
  readonly realGitPath: string;
  readonly repoDir: string;
  readonly baseSha: string;
  readonly privateConfigPath: string;
  readonly baseEnv: Env;
  readonly git: (args: readonly string[], cwd?: string) => Promise<string>;
  readonly stage: (files: Readonly<Record<string, string | Buffer>>) => Promise<void>;
  readonly commitFile: (fileName: string, content: string, message: string, authorName?: string) => Promise<string>;
  readonly runPreCommit: (env?: Env) => Promise<RunResult>;
  /** 远端固定是 origin；stdin 是 git 交给钩子的引用清单。 */
  readonly runPrePush: (stdin: string, env?: Env) => Promise<RunResult>;
  readonly cleanup: () => Promise<void>;
}

async function writeFiles(dir: string, files: Readonly<Record<string, string | Buffer>>): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, relPath)), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
}

/** 本地仓库已提交 .gitleaks.toml，origin 是临时目录里的裸仓库；钩子和扫描都用真 git、真 gitleaks。 */
export async function createHooksTestFixture(): Promise<HooksTestFixture> {
  const tempDir = await createGuardTempDir("orca-hooks-scan-");
  const homeDir = join(tempDir, "fake-home");
  await mkdir(homeDir);
  const privateConfigPath = join(tempDir, "fake-private.toml");
  await writeFile(privateConfigPath, buildFakePrivateConfigToml(), "utf8");
  const { binDir: toolBinDir, realGitPath } = await createIsolatedToolBin({
    dir: join(tempDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
    includeGitleaks: true,
  });
  if (realGitPath === null) throw new Error("测试环境缺少真 git");

  const baseEnv: Env = {
    PATH: toolBinDir,
    HOME: homeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ORCA_BOARD_PRIVATE_GITLEAKS: privateConfigPath,
  };
  const { localRepo: repoDir } = await createGuardRepoPair({ dir: tempDir, realGitPath, env: baseEnv });
  const git: HooksTestFixture["git"] = (args, cwd = repoDir) => runRealGit(realGitPath, cwd, args, baseEnv);
  const commitFile: HooksTestFixture["commitFile"] = (fileName, content, message, authorName) =>
    commitTestFile({
      realGitPath,
      repoDir,
      env: baseEnv,
      fileName,
      content,
      message,
      ...(authorName !== undefined ? { authorName } : {}),
    });
  await copyFile(join(REPO_ROOT, ".gitleaks.toml"), join(repoDir, ".gitleaks.toml"));
  await git(["add", ".gitleaks.toml"]);
  const baseSha = await commitFile("base.txt", "干净的起点\n", "base");
  await git(["push", "-q", "origin", "main"]);

  return {
    tempDir,
    toolBinDir,
    realGitPath,
    repoDir,
    baseSha,
    privateConfigPath,
    baseEnv,
    git,
    stage: async (files) => {
      await writeFiles(repoDir, files);
      await git(["add", "--", ...Object.keys(files)]);
    },
    commitFile,
    runPreCommit: (env = baseEnv) =>
      spawnCommand({ bin: join(HOOKS_DIR, "pre-commit"), args: [], cwd: repoDir, env }),
    runPrePush: (stdin, env = baseEnv) =>
      spawnCommand({ bin: join(HOOKS_DIR, "pre-push"), args: PRE_PUSH_ARGS, cwd: repoDir, env, stdin }),
    cleanup: () => removeGuardTempDir(tempDir),
  };
}

/** 工作流里的命令从仓库根起 `tools/…`，用 `$RUNNER_TEMP/bin` 下的 gitleaks。 */
export async function prepareWorkflowScan(
  fx: HooksTestFixture,
  command: string,
): Promise<(env?: Env) => Promise<RunResult>> {
  const runnerTemp = join(fx.tempDir, "runner-temp");
  await mkdir(runnerTemp);
  await symlink(fx.toolBinDir, join(runnerTemp, "bin"));
  await symlink(join(REPO_ROOT, "tools"), join(fx.repoDir, "tools"));
  return (env = {}) =>
    spawnCommand({
      bin: join(fx.toolBinDir, "bash"),
      args: ["-euo", "pipefail", "-c", command],
      cwd: fx.repoDir,
      env: { ...fx.baseEnv, RUNNER_TEMP: runnerTemp, ...env },
    });
}
