import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  buildFakePrivateConfigToml,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const REAL_PRE_PUSH_HOOK = join(REPO_ROOT, ".githooks/pre-push");
export const PUSH_CHECK_ENTRY_REL = "tools/quality/push/check-push.ts";
export const AUDIT_ENTRY_REL = "tools/quality/audit-scripts.ts";

interface HookRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly combined: string;
}

export interface HookAcceptanceFixture {
  readonly tempDir: string;
  readonly repoDir: string;
  readonly toolBinDir: string;
  readonly git: (args: readonly string[], cwd?: string, envOverride?: Readonly<Record<string, string | undefined>>) => Promise<string>;
  readonly remoteRefSha: (ref: string) => Promise<string | null>;
  readonly commitFiles: (files: Readonly<Record<string, string>>, message: string) => Promise<string>;
  readonly runGitPush: (args: readonly string[], env?: Readonly<Record<string, string | undefined>>) => Promise<HookRunResult>;
  readonly writePnpmTrap: (binDir: string, logFile: string) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

/** 先核对远端地址确实落在本测试的临时目录下，防止误推任何真实仓库。 */
function assertRemoteInsideTempDir(remoteUrl: string, tempDir: string): void {
  const normalizedUrl = resolve(remoteUrl);
  const normalizedTemp = resolve(tempDir);
  if (!normalizedUrl.startsWith(`${normalizedTemp}/`)) {
    throw new Error(`远端地址不在临时目录内，拒绝推送：${remoteUrl}`);
  }
}

async function copyIfExists(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  await cp(src, dest, {
    recursive: true,
    filter: (item) => !item.endsWith(".test.ts") && !item.endsWith("-test-fixture.ts"),
  });
}

async function copyRepoConfigAndTools(repoDir: string): Promise<void> {
  const hooksDir = join(repoDir, ".githooks");
  await mkdir(hooksDir, { recursive: true });
  await writeExecutableScript(join(hooksDir, "pre-push"), await readFile(REAL_PRE_PUSH_HOOK, "utf8"));
  await cp(join(REPO_ROOT, ".gitleaks.toml"), join(repoDir, ".gitleaks.toml"));
  for (const rel of [
    "tools/guard-shared.ts",
    "tools/guard",
    "tools/ci-guards",
    "tools/run-with-ci-env.ts",
    "tools/quality/check-shared.ts",
    "tools/quality/audit-scripts.ts",
    "tools/quality/stopgap-github.ts",
    "tools/quality/script-audit",
    "tools/quality/lint",
    "tools/quality/push",
  ]) {
    await copyIfExists(join(REPO_ROOT, rel), join(repoDir, rel));
  }
}

async function writeFreshAuditMarker(env: Readonly<Record<string, string | undefined>>, tempDir: string): Promise<void> {
  const stateHome = env["XDG_STATE_HOME"] ?? join(tempDir, "xdg-state");
  const recordDir = join(stateHome, "orca-board");
  if (!resolve(recordDir).startsWith(`${resolve(tempDir)}/`)) {
    throw new Error(`盘点记录路径不在临时目录内：${recordDir}`);
  }
  await mkdir(recordDir, { recursive: true, mode: 0o700 });
  const record = { version: 1, lastAudit: { at: new Date().toISOString(), scripts: {} }, noticeAt: null };
  await writeFile(join(recordDir, "script-audit-state.json"), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export async function createHookAcceptanceFixture(): Promise<HookAcceptanceFixture> {
  const tempDir = await mkdtemp(join(tmpdir(), "orca-pre-push-accept-"));
  const homeDir = join(tempDir, "home");
  await mkdir(homeDir, { recursive: true });
  const privateConfigPath = join(tempDir, "private.toml");
  await writeFile(privateConfigPath, buildFakePrivateConfigToml(), "utf8");
  const { binDir: toolBinDir, realGitPath } = await createIsolatedToolBin({
    dir: join(tempDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
    includeGitleaks: true,
  });
  if (realGitPath === null) {
    throw new Error("测试环境未找到真 git");
  }
  const baseEnv: Readonly<Record<string, string | undefined>> = {
    PATH: toolBinDir,
    HOME: homeDir,
    XDG_CONFIG_HOME: join(tempDir, "xdg-config"),
    XDG_STATE_HOME: join(tempDir, "xdg-state"),
    XDG_CACHE_HOME: join(tempDir, "xdg-cache"),
    XDG_DATA_HOME: join(tempDir, "xdg-data"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    ORCA_BOARD_PRIVATE_GITLEAKS: privateConfigPath,
    NO_COLOR: "1",
  };
  const remoteRepo = join(tempDir, "origin.git");
  const repoDir = join(tempDir, "repo");
  await runRealGit(realGitPath, tempDir, ["init", "-q", "--bare", "-b", "main", remoteRepo], baseEnv);
  await runRealGit(realGitPath, tempDir, ["init", "-q", "-b", "main", repoDir], baseEnv);
  await runRealGit(realGitPath, repoDir, ["remote", "add", "origin", remoteRepo], baseEnv);
  await copyRepoConfigAndTools(repoDir);
  await writeFreshAuditMarker(baseEnv, tempDir);
  await runRealGit(realGitPath, repoDir, ["config", "core.hooksPath", join(repoDir, ".githooks")], baseEnv);

  const git: HookAcceptanceFixture["git"] = (args, cwd = repoDir, envOverride) =>
    runRealGit(realGitPath, cwd, args, { ...baseEnv, ...envOverride });

  const remoteRefSha = async (ref: string): Promise<string | null> => {
    const res = await spawnCommand({
      bin: realGitPath,
      args: ["rev-parse", "--verify", "--quiet", ref],
      cwd: remoteRepo,
      env: baseEnv,
    });
    return res.code === 0 ? res.stdout.trim() : null;
  };

  const commitFiles = async (files: Readonly<Record<string, string>>, message: string): Promise<string> => {
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(dirname(join(repoDir, rel)), { recursive: true });
      await writeFile(join(repoDir, rel), content, "utf8");
    }
    await git(["add", "--", ...Object.keys(files)]);
    await git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };

  const runGitPush = async (
    args: readonly string[],
    env: Readonly<Record<string, string | undefined>> = baseEnv,
  ): Promise<HookRunResult> => {
    const remoteUrl = await git(["ls-remote", "--get-url", "origin"]);
    assertRemoteInsideTempDir(remoteUrl, tempDir);
    const res = await spawnCommand({
      bin: realGitPath,
      args: ["push", ...args],
      cwd: repoDir,
      env: { ...baseEnv, ...env, GIT_ALLOW_PROTOCOL: "file" },
    });
    return {
      code: res.code,
      stdout: stripVTControlCharacters(res.stdout),
      stderr: stripVTControlCharacters(res.stderr),
      combined: stripVTControlCharacters(`${res.stdout}\n${res.stderr}`),
    };
  };

  const writePnpmTrap = (binDir: string, logFile: string): Promise<void> =>
    writeExecutableScript(
      join(binDir, "pnpm"),
      `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(logFile)}\necho "[FORBIDDEN_PNPM_INVOKED]" >&2\nexit 97\n`,
    );

  return {
    tempDir,
    repoDir,
    toolBinDir,
    git,
    remoteRefSha,
    commitFiles,
    runGitPush,
    writePnpmTrap,
    cleanup: () => rm(tempDir, { recursive: true, force: true }),
  };
}

export async function writeShimBinDir(
  fx: HookAcceptanceFixture,
  name: string,
  nodeScriptBody: string,
): Promise<{ readonly binDir: string; readonly pathEnv: string }> {
  const binDir = join(fx.tempDir, name);
  await mkdir(binDir, { recursive: true });
  await writeExecutableScript(join(binDir, "node"), `#!/usr/bin/env bash\nset -u\n${nodeScriptBody}\n`);
  return { binDir, pathEnv: [binDir, fx.toolBinDir].join(delimiter) };
}
