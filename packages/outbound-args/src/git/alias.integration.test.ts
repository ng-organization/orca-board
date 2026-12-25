import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  parseGitAliasLookupOutput,
  resolveGitCommand,
  sanitizeGitEnv,
  type GitAliasLookupFn,
} from "../index.ts";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "orca-outbound-alias-int-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function runGit(cwd: string, args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<{
  readonly code: number;
  readonly stdout: string;
}> {
  return new Promise((resolvePromise) => {
    execFile("git", args, { cwd, env }, (err, stdout) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : 1;
      resolvePromise({ code, stdout });
    });
  });
}

function createCleanGitAliasLookup(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): GitAliasLookupFn {
  const cleanEnv = sanitizeGitEnv(env, "guard");
  return async ({ lookupArgs }) => {
    const res = await runGit(cwd, lookupArgs, cleanEnv);
    if (res.code === 0) return { kind: "found", value: parseGitAliasLookupOutput(res.stdout) ?? "" };
    if (res.code === 1) return { kind: "not_found" };
    return { kind: "error", message: `exit ${String(res.code)}` };
  };
}

async function setupAliasFixture(): Promise<{
  readonly repoDir: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
}> {
  const fakeHome = join(tempDir, "home");
  const repoDir = join(tempDir, "repo");
  await mkdir(fakeHome, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const globalConfigPath = join(fakeHome, ".gitconfig");
  const includedConfigPath = join(fakeHome, "included.gitconfig");
  await writeFile(includedConfigPath, "[alias]\n  incpush = push origin main\n", "utf8");
  await writeFile(
    globalConfigPath,
    [
      "[alias]",
      "  globalpush = push --no-verify",
      "  chainpush = repopush",
      "  bangalias = !git push origin main",
      "[include]",
      `  path = ${includedConfigPath}`,
      "",
    ].join("\n"),
    "utf8",
  );
  const baseEnv: Readonly<Record<string, string | undefined>> = {
    HOME: fakeHome,
    PATH: process.env["PATH"],
  };
  await runGit(repoDir, ["init", "-q", "-b", "main"], { ...baseEnv, GIT_CONFIG_NOSYSTEM: "1" });
  await runGit(repoDir, ["config", "--local", "alias.repopush", "push"], { ...baseEnv, GIT_CONFIG_NOSYSTEM: "1" });
  return { repoDir, baseEnv };
}

it("真 git 集成测试：清洗后环境下仓库配置、$HOME/.gitconfig、include.path 与链式别名展开全部命中，! shell 别名拒绝", async () => {
  const { repoDir, baseEnv } = await setupAliasFixture();
  const lookup = createCleanGitAliasLookup(repoDir, baseEnv);

  expect(await resolveGitCommand(["repopush", "origin", "main"], { env: baseEnv, lookupConfigAlias: lookup })).toMatchObject({
    kind: "push",
    remote: "origin",
  });
  expect(await resolveGitCommand(["globalpush", "origin", "main"], { env: baseEnv, lookupConfigAlias: lookup })).toMatchObject({
    kind: "push",
    skipRepoHook: true,
  });
  expect(await resolveGitCommand(["incpush"], { env: baseEnv, lookupConfigAlias: lookup })).toMatchObject({
    kind: "push",
    remote: "origin",
  });
  expect(await resolveGitCommand(["CHAINPUSH", "origin", "main"], { env: baseEnv, lookupConfigAlias: lookup })).toMatchObject({
    kind: "push",
  });
  expect(await resolveGitCommand(["bangalias"], { env: baseEnv, lookupConfigAlias: lookup })).toMatchObject({
    kind: "deny",
    code: "shell_alias_denied",
  });
});

it("真 git 集成测试：单数 GIT_CONFIG 欺骗被显式拒绝，命令行 -c / --config-env 直接拒绝", async () => {
  const { repoDir, baseEnv } = await setupAliasFixture();
  const benignCfg = join(tempDir, "benign.gitconfig");
  await writeFile(benignCfg, "[alias]\n  repopush = status\n  bangalias = status\n", "utf8");
  const spoofEnv = { ...baseEnv, GIT_CONFIG: benignCfg };
  const spoofLookup = createCleanGitAliasLookup(repoDir, spoofEnv);

  expect(await resolveGitCommand(["repopush", "origin", "main"], { env: spoofEnv, lookupConfigAlias: spoofLookup })).toMatchObject({
    kind: "deny",
    code: "disallowed_env_var",
  });
  expect(await resolveGitCommand(["bangalias"], { env: spoofEnv, lookupConfigAlias: spoofLookup })).toMatchObject({
    kind: "deny",
    code: "disallowed_env_var",
  });

  const lookup = createCleanGitAliasLookup(repoDir, baseEnv);
  expect(await resolveGitCommand(["-c", "alias.p=push", "p", "origin", "main"], { env: baseEnv, lookupConfigAlias: lookup })).toMatchObject({
    kind: "deny",
    code: "disallowed_global_flag",
  });
  expect(await resolveGitCommand(["--config-env", "alias.pe=ORCA_TEST_ALIAS", "pe"], { env: baseEnv, lookupConfigAlias: lookup })).toMatchObject({
    kind: "deny",
    code: "disallowed_global_flag",
  });
});
