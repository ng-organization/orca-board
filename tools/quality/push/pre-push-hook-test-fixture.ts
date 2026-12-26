import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { expect } from "vitest";
import {
  buildFakePrivateConfigToml,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { resolveScriptAuditPaths } from "../script-audit/script-audit-config.ts";
import { writePrivateFile, type ScriptAuditRecord } from "../script-audit/script-audit-record.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const HOOKS_DIR = join(REPO_ROOT, ".githooks");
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
  readonly auditConfigFile: string;
  readonly git: (args: readonly string[], cwd?: string, envOverride?: Readonly<Record<string, string | undefined>>) => Promise<string>;
  readonly remoteRefSha: (ref: string) => Promise<string | null>;
  readonly commitFiles: (files: Readonly<Record<string, string>>, message: string) => Promise<string>;
  readonly runGitPush: (
    args: readonly string[],
    env?: Readonly<Record<string, string | undefined>>,
    cwd?: string,
  ) => Promise<HookRunResult>;
  /** 另起一个进程组推送，给「推到一半按 Ctrl-C」用；调用方自己只按返回的进程号发信号。 */
  readonly startGitPush: (args: readonly string[], env?: Readonly<Record<string, string | undefined>>) => Promise<ChildProcess>;
  readonly writePnpmTrap: (binDir: string, logFile: string) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

/** 先核对推送目录和远端的每一个推送地址都在本测试的临时目录下，防止误推任何真实仓库。 */
async function assertPushStaysInTempDir(
  git: (args: readonly string[], cwd: string) => Promise<string>,
  cwd: string,
  tempDir: string,
): Promise<void> {
  const root = `${await realpath(tempDir)}/`;
  const pushUrls = (await git(["remote", "get-url", "--push", "--all", "origin"], cwd)).split("\n");
  for (const target of [cwd, ...pushUrls]) {
    const real = await realpath(target);
    if (!real.startsWith(root)) {
      throw new Error(`不在临时目录内，拒绝推送：${target}`);
    }
  }
}

async function writeFreshAuditMarker(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  tempDir: string,
): Promise<void> {
  const { recordFile } = resolveScriptAuditPaths({ env, homeDir });
  if (!resolve(recordFile).startsWith(`${resolve(tempDir)}/`)) {
    throw new Error(`盘点记录路径不在临时目录内：${recordFile}`);
  }
  const record: ScriptAuditRecord = { version: 1, lastAudit: { at: new Date().toISOString(), scripts: {} }, noticeAt: null };
  await writePrivateFile(recordFile, JSON.stringify(record));
}

export async function createHookAcceptanceFixture(
  options: { readonly scriptsJustAudited?: boolean } = {},
): Promise<HookAcceptanceFixture> {
  const scriptsJustAudited = options.scriptsJustAudited ?? true;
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
  const { configFile: auditConfigFile } = resolveScriptAuditPaths({ env: baseEnv, homeDir });
  if (!resolve(auditConfigFile).startsWith(`${resolve(tempDir)}/`)) {
    throw new Error(`盘点配置路径不在临时目录内：${auditConfigFile}`);
  }
  const remoteRepo = join(tempDir, "origin.git");
  const repoDir = join(tempDir, "repo");
  await runRealGit(realGitPath, tempDir, ["init", "-q", "--bare", "-b", "main", remoteRepo], baseEnv);
  await runRealGit(realGitPath, tempDir, ["init", "-q", "-b", "main", repoDir], baseEnv);
  await runRealGit(realGitPath, repoDir, ["remote", "add", "origin", remoteRepo], baseEnv);
  // 钩子直接指到仓库自己的 .githooks（与 tools/guard/scan/hooks-test-fixture.ts 一致），
  // 这样 $(dirname "$0")/../tools/... 能直接解析到仓库真实的脚本与 workspace 依赖，
  // 而不是往临时仓库里拷一份残缺的 tools/。
  await cp(join(REPO_ROOT, ".gitleaks.toml"), join(repoDir, ".gitleaks.toml"));
  // 这份规则不进样例仓库的提交，也不许让样例仓库显得有没提交的改动。
  await writeFile(join(repoDir, ".git/info/exclude"), ".gitleaks.toml\n", "utf8");
  if (scriptsJustAudited) {
    await writeFreshAuditMarker(baseEnv, homeDir, tempDir);
  }
  await runRealGit(realGitPath, repoDir, ["config", "core.hooksPath", HOOKS_DIR], baseEnv);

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

  const runGitPush: HookAcceptanceFixture["runGitPush"] = async (args, env = baseEnv, cwd = repoDir) => {
    await assertPushStaysInTempDir(git, cwd, tempDir);
    const res = await spawnCommand({
      bin: realGitPath,
      args: ["push", ...args],
      cwd,
      env: { ...baseEnv, ...env, GIT_ALLOW_PROTOCOL: "file" },
    });
    return {
      code: res.code,
      stdout: stripVTControlCharacters(res.stdout),
      stderr: stripVTControlCharacters(res.stderr),
      combined: stripVTControlCharacters(`${res.stdout}\n${res.stderr}`),
    };
  };

  const startGitPush: HookAcceptanceFixture["startGitPush"] = async (args, env = baseEnv) => {
    await assertPushStaysInTempDir(git, repoDir, tempDir);
    return spawn(realGitPath, ["push", ...args], {
      cwd: repoDir,
      env: { ...baseEnv, ...env, GIT_ALLOW_PROTOCOL: "file" },
      stdio: "ignore",
      detached: true,
    });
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
    auditConfigFile,
    git,
    remoteRefSha,
    commitFiles,
    runGitPush,
    startGitPush,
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

const DEPENDENCY_CONFIG =
  '{"compilerOptions":{"noEmit":true,"strict":true,"target":"ES2022","module":"ESNext","moduleResolution":"bundler"},"include":';

/**
 * 样例仓库本身是干净的：八步检查全过。照本仓库的样子分工作区，packages/app 有自己的依赖目录，
 * 里面一个外部依赖、一个指向同仓库另一个包的链接。
 */
const SAMPLE_BASE_FILES: Readonly<Record<string, string>> = {
  ".gitignore": "node_modules/\n",
  "package.json": '{"name":"hook-accept","private":true,"type":"module"}\n',
  "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  - "packages/*"\n',
  "tsconfig.json": `${DEPENDENCY_CONFIG}["packages/**/*.ts"]}\n`,
  "apps/board/package.json": '{"name":"@hook-accept/board","version":"0.0.0","private":true,"type":"module"}\n',
  "apps/board/tsconfig.json": `${DEPENDENCY_CONFIG}["src/**/*.tsx"]}\n`,
  "apps/board/src/BoardView.tsx": 'export function BoardView(): string { return "ok"; }\n',
  "eslint.config.ts": 'export default [{ files: ["**/*.ts"], rules: { "no-unused-vars": "error" } }];\n',
  "packages/sample/package.json":
    '{"name":"@hook-accept/sample","version":"0.0.0","private":true,"type":"module","exports":{".":"./src/changed.ts"}}\n',
  "packages/sample/src/unchanged.ts": "const unusedInUnchanged = 1;\nexport const ok = 1;\n",
  "packages/sample/src/changed.ts": "export const changed = 1;\n",
  "packages/app/package.json":
    '{"name":"@hook-accept/app","version":"0.0.0","private":true,"type":"module","dependencies":{"@hook-accept/sample":"workspace:*","fixture-dep":"1.0.0"}}\n',
  "packages/app/src/use.ts":
    'import { changed } from "@hook-accept/sample";\nimport { depValue } from "fixture-dep";\nexport const total: number = depValue + changed;\n',
  "GLOSSARY.md": "# orca-board\n",
  "tools/quality/check-dup.ts": "process.exitCode = 0;\n",
  // 跟本仓库的目录检查一样按 git 跟踪的文件查：清单里出现放错地方的文件就红。
  "tools/layout/check-layout.ts":
    'import { execFileSync } from "node:child_process";\nif (execFileSync("git", ["ls-files"], { encoding: "utf8" }).includes("misplaced.ts")) {\n  console.error("packages/sample/src/misplaced.ts 放错了地方");\n  process.exitCode = 1;\n}\n',
  "tools/docs/glossary/check-glossary.ts": "process.exitCode = 0;\n",
  "tools/quality/check-comments.ts": "process.exitCode = 0;\n",
  "tools/quality/knip.json":
    '{"workspaces":{".":{"entry":["tools/**/*.ts"],"project":["tools/**/*.ts"]},"apps/*":{"entry":["src/**/*.tsx"],"project":["src/**/*.tsx"]},"packages/*":{"entry":["src/**/*.ts"],"project":["src/**/*.ts"]}}}\n',
  ".dependency-cruiser.mjs": "export default { forbidden: [] };\n",
};

/** 装依赖：根目录是实目录、里面逐项借本仓库的，packages/app 另有自己的一份（跟 pnpm 的摆法一样）。 */
export async function seedDependencies(fx: HookAcceptanceFixture, checkoutDir: string = fx.repoDir): Promise<void> {
  const rootModules = join(checkoutDir, "node_modules");
  await mkdir(rootModules);
  for (const name of await readdir(join(REPO_ROOT, "node_modules"))) {
    await symlink(join(REPO_ROOT, "node_modules", name), join(rootModules, name));
  }
  const storeDir = join(fx.tempDir, "store", "fixture-dep");
  await mkdir(storeDir, { recursive: true });
  await writeFile(join(storeDir, "package.json"), '{"name":"fixture-dep","version":"1.0.0","types":"index.d.ts","main":"index.js"}\n');
  await writeFile(join(storeDir, "index.d.ts"), "export declare const depValue: number;\n");
  await writeFile(join(storeDir, "index.js"), "exports.depValue = 1;\n");
  const appModules = join(checkoutDir, "packages/app/node_modules");
  await mkdir(join(appModules, "@hook-accept"), { recursive: true });
  await symlink(storeDir, join(appModules, "fixture-dep"), "dir");
  await symlink("../../../sample", join(appModules, "@hook-accept/sample"), "dir");
}

/** 样例仓库装好依赖前的起点：base 已在远端 main 上，当前在自己的分支。 */
export async function createSampleHookFixture(): Promise<HookAcceptanceFixture> {
  const fx = await createHookAcceptanceFixture();
  await fx.commitFiles(SAMPLE_BASE_FILES, "base");
  await fx.git(["push", "--no-verify", "-q", "-u", "origin", "main"]);
  await fx.git(["checkout", "-q", "-b", "feat/hook-check"]);
  return fx;
}

/** 放行必须是因为八步都查过了，不是因为检查跑不起来；干净的工作目录也不许报有改动。 */
export function expectAllStepsPassed(output: string): void {
  expect(output).toContain("全部 9 步检查通过");
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return !(err instanceof Error && "code" in err && err.code === "ESRCH");
  }
}
