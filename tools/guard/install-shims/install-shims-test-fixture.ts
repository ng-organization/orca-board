import { cp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
export const INSTALL_SHIMS_SCRIPT = resolve(import.meta.dirname, "..", "..", "install-shims.ts");

export interface InstallerFixture {
  readonly tempDir: string;
  readonly binDir: string;
  readonly installDir: string;
  readonly realGitPath: string;
  readonly realGhPath: string;
  readonly realGhLogPath: string;
  readonly gitleaksPath: string;
  readonly bashPath: string;
  readonly toolBinDir: string;
  readonly privateConfigPath: string;
  readonly remoteRepo: string;
  readonly localRepo: string;
  readonly commitLocal: (fileName: string, content: string, message: string) => Promise<string>;
  readonly readRemoteMain: () => Promise<string>;
  readonly cleanup: () => Promise<void>;
}

async function initFixtureGitRepos(params: {
  readonly tempDir: string;
  readonly realGitPath: string;
  readonly toolBinDir: string;
}): Promise<{
  readonly remoteRepo: string;
  readonly localRepo: string;
  readonly gitSetupEnv: Record<string, string | undefined>;
}> {
  const setupHome = join(params.tempDir, "setup-home");
  await mkdir(setupHome);
  const gitSetupEnv: Record<string, string | undefined> = {
    PATH: params.toolBinDir,
    HOME: setupHome,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const { remoteRepo, localRepo } = await createGuardRepoPair({
    dir: params.tempDir,
    realGitPath: params.realGitPath,
    env: gitSetupEnv,
  });
  return { remoteRepo, localRepo, gitSetupEnv };
}

async function createFakeRealGh(
  tempDir: string,
  bashPath: string,
): Promise<{ readonly realGhPath: string; readonly realGhLogPath: string }> {
  const realGhDir = join(tempDir, "real-gh-bin");
  await mkdir(realGhDir);
  const realGhPath = join(realGhDir, "gh");
  const realGhLogPath = join(tempDir, "real-gh-calls.log");
  await writeExecutableScript(
    realGhPath,
    [
      `#!${bashPath}`,
      'if [ "${1:-}" = "--version" ]; then echo "gh version 2.80.0 (test)"; exit 0; fi',
      `printf 'ARGS:%s\\n' "$*" >> "${realGhLogPath}"`,
      'if [ "${1:-}" = "issue" ] && [ "${2:-}" = "view" ]; then echo "REAL_GH_VIEW"; exit 0; fi',
      'echo "REAL_GH_OK"',
      "",
    ].join("\n"),
  );
  return { realGhPath, realGhLogPath };
}

export async function createInstallerFixture(): Promise<InstallerFixture> {
  const tempDir = await createGuardTempDir("orca-install-shims-e2e-");
  const binDir = join(tempDir, "installed-bin");
  const installDir = join(tempDir, "installed-shims");
  const privateConfigPath = join(tempDir, "fake-private.toml");
  await writeFile(privateConfigPath, buildFakePrivateConfigToml(), "utf8");

  const tools = await createIsolatedToolBin({
    dir: join(tempDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
    includeGitleaks: true,
  });
  if (tools.realGitPath === null || tools.gitleaksPath === null) {
    throw new Error("测试环境缺少真 git 或 gitleaks");
  }
  const bashPath = join(tools.binDir, "bash");
  const { realGhPath, realGhLogPath } = await createFakeRealGh(tempDir, bashPath);

  const repos = await initFixtureGitRepos({
    tempDir,
    realGitPath: tools.realGitPath,
    toolBinDir: tools.binDir,
  });
  const realGitPath = tools.realGitPath;
  return {
    tempDir,
    binDir,
    installDir,
    realGitPath,
    realGhPath,
    realGhLogPath,
    gitleaksPath: tools.gitleaksPath,
    bashPath,
    toolBinDir: tools.binDir,
    privateConfigPath,
    remoteRepo: repos.remoteRepo,
    localRepo: repos.localRepo,
    commitLocal: (fileName, content, message) =>
      commitTestFile({
        realGitPath,
        repoDir: repos.localRepo,
        env: repos.gitSetupEnv,
        fileName,
        content,
        message,
      }),
    readRemoteMain: () =>
      runRealGit(realGitPath, repos.remoteRepo, ["rev-parse", "refs/heads/main"], repos.gitSetupEnv),
    cleanup: () => removeGuardTempDir(tempDir),
  };
}

export async function createFakeMainCheckout(targetDir: string): Promise<void> {
  await mkdir(join(targetDir, "packages"), { recursive: true });
  await cp(join(REPO_ROOT, "tools"), join(targetDir, "tools"), { recursive: true });
  await cp(join(REPO_ROOT, "packages", "contract"), join(targetDir, "packages", "contract"), {
    recursive: true,
  });
  await cp(join(REPO_ROOT, "package.json"), join(targetDir, "package.json"));
  await symlink(join(REPO_ROOT, "node_modules"), join(targetDir, "node_modules"));
}

export async function breakCheckoutWithMissingDep(checkoutDir: string): Promise<void> {
  const brokenCode =
    'import "uninstalled-future-dep-xyz-999";\nthrow new Error("MUST_NOT_LOAD_CHECKOUT");\n';
  await writeFile(join(checkoutDir, "tools", "check-git-push.ts"), brokenCode, "utf8");
  await writeFile(join(checkoutDir, "tools", "check-outbound-github.ts"), brokenCode, "utf8");
  await writeFile(join(checkoutDir, "tools", "guard", "gitleaks-runner.ts"), brokenCode, "utf8");
  await writeFile(join(checkoutDir, "tools", "git-push-shim.sh"), "#!/bin/bash\nexit 99\n", "utf8");
  await rm(join(checkoutDir, "node_modules"));
}
