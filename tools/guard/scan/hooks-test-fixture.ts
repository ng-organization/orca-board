import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildFakePrivateConfigToml,
  commitTestFile,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
} from "../../testing/fixtures/guard-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const PRE_COMMIT_HOOK = join(REPO_ROOT, ".githooks", "pre-commit");
const PRE_PUSH_HOOK = join(REPO_ROOT, ".githooks", "pre-push");
export const SECRETS_WORKFLOW = join(REPO_ROOT, ".github", "workflows", "secrets.yml");
const GITLEAKS_TOML = join(REPO_ROOT, ".gitleaks.toml");
const BASE_REPO_ENTRIES: ReadonlySet<string> = new Set([
  ".git",
  ".gitleaks.toml",
  "tools",
  "packages",
  "node_modules",
]);
const BASE_TEMP_ENTRIES: ReadonlySet<string> = new Set([
  "fake-home",
  "fake-private.toml",
  "tool-bin",
  "runner-temp",
  "repo",
]);

async function removeExtraEntries(
  dir: string,
  allowed: ReadonlySet<string>,
): Promise<void> {
  const entries = await readdir(dir);
  await Promise.all(
    entries
      .filter((entry) => !allowed.has(entry))
      .map((entry) => rm(join(dir, entry), { recursive: true, force: true })),
  );
}

export function extractSecretsScanRunCommand(workflowText: string): string {
  const match = workflowText.match(
    /-\s*name:\s*Scan all commits[\s\S]*?^\s*run:\s*(.+)$/m,
  );
  if (match?.[1] === undefined) {
    throw new Error("未在 .github/workflows/secrets.yml 中找到 Scan all commits 步骤的 run 命令");
  }
  const raw = match[1].trim();
  if (
    (raw.startsWith("'") && raw.endsWith("'")) ||
    (raw.startsWith('"') && raw.endsWith('"'))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

export interface HooksTestFixture {
  readonly tempDir: string;
  readonly toolBinDir: string;
  readonly realGitPath: string;
  readonly repoDir: string;
  readonly baseEnv: Record<string, string | undefined>;
  readonly git: (args: readonly string[], cwd?: string) => Promise<string>;
  readonly commitFile: (
    fileName: string,
    content: string,
    message: string,
    authorName?: string,
  ) => Promise<string>;
  readonly runPreCommit: (
    env?: Record<string, string | undefined>,
  ) => ReturnType<typeof spawnCommand>;
  readonly runPrePush: (params: {
    readonly remote?: string;
    readonly url?: string;
    readonly refName?: string;
    readonly newSha: string;
    readonly oldSha: string;
    readonly env?: Record<string, string | undefined>;
  }) => ReturnType<typeof spawnCommand>;
  readonly reset: () => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

async function initFixtureRepo(
  repoDir: string,
  git: (args: readonly string[], cwd?: string) => Promise<string>,
): Promise<void> {
  await mkdir(repoDir);
  await git(["init", "-q", "-b", "main"]);
  await copyFile(GITLEAKS_TOML, join(repoDir, ".gitleaks.toml"));
  await git(["add", ".gitleaks.toml"]);
  await git([
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  await symlink(join(REPO_ROOT, "tools"), join(repoDir, "tools"));
  await symlink(join(REPO_ROOT, "packages"), join(repoDir, "packages"));
  await symlink(join(REPO_ROOT, "node_modules"), join(repoDir, "node_modules"));
}

function buildResetFixture(
  repoDir: string,
  tempDir: string,
  git: (args: readonly string[], cwd?: string) => Promise<string>,
  baseSha: string,
): () => Promise<void> {
  return async () => {
    await git(["checkout", "-q", "-f", "-B", "main", baseSha]);
    await removeExtraEntries(repoDir, BASE_REPO_ENTRIES);
    await removeExtraEntries(tempDir, BASE_TEMP_ENTRIES);
  };
}

function buildRunPrePush(
  repoDir: string,
  baseEnv: Record<string, string | undefined>,
): HooksTestFixture["runPrePush"] {
  return ({
    remote = "origin",
    url = "https://example.invalid/repo.git",
    refName = "refs/heads/main",
    newSha,
    oldSha,
    env = baseEnv,
  }) =>
    spawnCommand({
      bin: PRE_PUSH_HOOK,
      args: [remote, url],
      cwd: repoDir,
      env,
      stdin: `${refName} ${newSha} ${refName} ${oldSha}\n`,
    });
}

export async function createHooksTestFixture(): Promise<HooksTestFixture> {
  const tempDir = await mkdtemp(join(tmpdir(), "orca-hooks-e2e-"));
  const fakeHomeDir = join(tempDir, "fake-home");
  await mkdir(fakeHomeDir);
  const fakePrivateConfigPath = join(tempDir, "fake-private.toml");
  await writeFile(fakePrivateConfigPath, buildFakePrivateConfigToml(), "utf8");

  const tools = await createIsolatedToolBin({
    dir: join(tempDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
    includeGitleaks: true,
  });
  if (tools.realGitPath === null || tools.gitleaksPath === null) {
    throw new Error("缺少 git 或 gitleaks");
  }
  const { binDir: toolBinDir, realGitPath, gitleaksPath } = tools;

  const runnerTempDir = join(tempDir, "runner-temp");
  await mkdir(join(runnerTempDir, "bin"), { recursive: true });
  await symlink(gitleaksPath, join(runnerTempDir, "bin", "gitleaks"));

  const baseEnv: Record<string, string | undefined> = {
    PATH: toolBinDir,
    HOME: fakeHomeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ORCA_BOARD_NODE_BIN: process.execPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: fakePrivateConfigPath,
    RUNNER_TEMP: runnerTempDir,
  };
  const repoDir = join(tempDir, "repo");
  const git = (args: readonly string[], cwd = repoDir): Promise<string> =>
    runRealGit(realGitPath, cwd, args, baseEnv);
  await initFixtureRepo(repoDir, git);
  const baseSha = await git(["rev-parse", "HEAD"]);

  return {
    tempDir,
    toolBinDir,
    realGitPath,
    repoDir,
    baseEnv,
    git,
    commitFile: (fileName, content, message, authorName) =>
      commitTestFile({
        realGitPath,
        repoDir,
        env: baseEnv,
        fileName,
        content,
        message,
        ...(authorName !== undefined ? { authorName } : {}),
      }),
    runPreCommit: (env = baseEnv) =>
      spawnCommand({ bin: PRE_COMMIT_HOOK, args: [], cwd: repoDir, env }),
    runPrePush: buildRunPrePush(repoDir, baseEnv),
    reset: buildResetFixture(repoDir, tempDir, git, baseSha),
    cleanup: () => rm(tempDir, { recursive: true, force: true }),
  };
}
