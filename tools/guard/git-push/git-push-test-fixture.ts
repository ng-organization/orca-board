import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { writeFakeGitConfig } from "../../testing/fixtures/fake-git-home.ts";
import {
  buildFakePrivateConfigToml,
  commitTestFile,
  createIsolatedToolBin,
  runRealGit,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import {
  createGuardRepoPair,
  createGuardTempDir,
  removeGuardTempDir,
} from "../../testing/real-program-guard/guard-workspace.ts";

export const CHECK_GIT_PUSH_SCRIPT = resolve(import.meta.dirname, "..", "..", "check-git-push.ts");
export const GIT_PUSH_SHIM_SCRIPT = resolve(import.meta.dirname, "..", "..", "git-push-shim.sh");

export interface GitPushFixture {
  readonly tempDir: string;
  readonly toolBinDir: string;
  readonly realGitPath: string;
  readonly shimDir: string;
  readonly shimGit: string;
  readonly remoteRepo: string;
  readonly localRepo: string;
  readonly baseEnv: Record<string, string | undefined>;
  readonly gitLocal: (args: readonly string[]) => Promise<string>;
  readonly remoteRef: (
    ref?: string,
    env?: Readonly<Record<string, string | undefined>>,
  ) => Promise<string>;
  readonly commitFile: (fileName: string, content: string, message: string) => Promise<string>;
  readonly cleanup: () => Promise<void>;
}

export async function createGitPushFixture(): Promise<GitPushFixture> {
  const tempDir = await createGuardTempDir("orca-push-guard-e2e-");
  const fakeHomeDir = join(tempDir, "fake-home");
  await mkdir(fakeHomeDir);
  await writeFakeGitConfig(fakeHomeDir);
  const fakePrivateConfigPath = join(tempDir, "fake-gitleaks-private.toml");
  const shimDir = join(tempDir, "shim-bin");
  await mkdir(shimDir);
  await writeFile(fakePrivateConfigPath, buildFakePrivateConfigToml(), "utf8");

  const shimGit = join(shimDir, "git");
  await writeExecutableScript(
    shimGit,
    `#!/usr/bin/env bash\nexec env ORCA_BOARD_GIT_SHIM="$0" "${GIT_PUSH_SHIM_SCRIPT}" "$@"\n`,
  );

  const isolated = await createIsolatedToolBin({
    dir: join(tempDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
    includeGitleaks: true,
  });
  if (isolated.realGitPath === null || isolated.gitleaksPath === null) {
    throw new Error("测试环境缺少真 git 或 gitleaks 可执行文件");
  }
  const { binDir: toolBinDir, realGitPath, gitleaksPath } = isolated;

  const baseEnv: Record<string, string | undefined> = {
    PATH: [shimDir, toolBinDir].join(delimiter),
    HOME: fakeHomeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ORCA_BOARD_REAL_GIT: realGitPath,
    ORCA_BOARD_NODE_BIN: process.execPath,
    ORCA_BOARD_GITLEAKS_BIN: gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: fakePrivateConfigPath,
  };

  const { remoteRepo, localRepo } = await createGuardRepoPair({
    dir: tempDir,
    realGitPath,
    env: baseEnv,
  });

  const commitFile = (fileName: string, content: string, message: string): Promise<string> =>
    commitTestFile({ realGitPath, repoDir: localRepo, env: baseEnv, fileName, content, message });

  return {
    tempDir,
    toolBinDir,
    realGitPath,
    shimDir,
    shimGit,
    remoteRepo,
    localRepo,
    baseEnv,
    gitLocal: (args) => runRealGit(realGitPath, localRepo, args, baseEnv),
    remoteRef: (ref = "refs/heads/main", env = baseEnv) =>
      runRealGit(realGitPath, remoteRepo, ["rev-parse", ref], env),
    commitFile,
    cleanup: () => removeGuardTempDir(tempDir),
  };
}
