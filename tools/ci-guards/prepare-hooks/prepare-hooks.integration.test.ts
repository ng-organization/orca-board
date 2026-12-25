import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  commitTestFile,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
} from "../../testing/fixtures/guard-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const LOCK_MARKER = "locked-by-test\n";

const PackageJsonSchema = z.object({
  scripts: z.object({
    prepare: z.string().min(1),
  }),
});

interface IsolatedSandbox {
  readonly rootDir: string;
  readonly realGitPath: string;
  readonly globalConfigPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface CommandOutcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface LockedRunOutcome extends CommandOutcome {
  readonly beforeBytes: Buffer;
  readonly afterBytes: Buffer;
  readonly lockText: string;
}

let sandbox: IsolatedSandbox;
let prepareScript = "";

function buildIsolatedGitEnv(params: {
  readonly binDir: string;
  readonly homeDir: string;
  readonly globalConfigPath: string;
  readonly ceilingDir: string;
}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") && key !== "LANGUAGE") {
      env[key] = value;
    }
  }
  env["PATH"] = [params.binDir, "/usr/bin", "/bin"].join(delimiter);
  env["HOME"] = params.homeDir;
  env["XDG_CONFIG_HOME"] = join(params.homeDir, ".config");
  env["GIT_CONFIG_GLOBAL"] = params.globalConfigPath;
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  env["GIT_CEILING_DIRECTORIES"] = params.ceilingDir;
  env["LC_ALL"] = "C";
  env["LANG"] = "C";
  return env;
}

async function readPrepareScriptFromPackageJson(): Promise<string> {
  const raw = await readFile(join(REPO_ROOT, "package.json"), "utf8");
  return parseJson(raw, PackageJsonSchema).scripts.prepare;
}

async function initTempRepo(name: string): Promise<string> {
  const repoDir = join(sandbox.rootDir, name);
  await mkdir(repoDir, { recursive: true });
  await runRealGit(sandbox.realGitPath, repoDir, ["init", "-q", "-b", "main"], sandbox.env);
  return repoDir;
}

async function initRepoWithWorktree(prefix: string): Promise<{
  readonly mainRepo: string;
  readonly worktreeDir: string;
}> {
  const mainRepo = await initTempRepo(`${prefix}-main`);
  await commitTestFile({
    realGitPath: sandbox.realGitPath,
    repoDir: mainRepo,
    env: sandbox.env,
    fileName: "README.txt",
    content: "seed\n",
    message: "seed commit",
  });
  const worktreeDir = join(sandbox.rootDir, `${prefix}-wt`);
  await runRealGit(
    sandbox.realGitPath,
    mainRepo,
    ["worktree", "add", "-q", "-b", "topic", worktreeDir],
    sandbox.env,
  );
  return { mainRepo, worktreeDir };
}

function runShellScript(cwd: string, script: string): Promise<CommandOutcome> {
  return spawnCommand({
    bin: "sh",
    args: ["-c", script],
    cwd,
    env: sandbox.env,
  });
}

async function getEffectiveHooksPath(cwd: string): Promise<string | null> {
  const res = await spawnCommand({
    bin: sandbox.realGitPath,
    args: ["config", "--get", "core.hooksPath"],
    cwd,
    env: sandbox.env,
  });
  if (res.code === 0) {
    return res.stdout.trim();
  }
  if (res.code === 1 && res.stderr.length === 0) {
    return null;
  }
  throw new Error(`读取 core.hooksPath 异常（exit=${String(res.code)}）：${res.stderr}`);
}

async function lockRepoConfig(repoDir: string): Promise<Buffer> {
  const beforeBytes = await readFile(join(repoDir, ".git", "config"));
  await writeFile(join(repoDir, ".git", "config.lock"), LOCK_MARKER, {
    encoding: "utf8",
    flag: "wx",
  });
  return beforeBytes;
}

async function runOnLockedRepo(params: {
  readonly name: string;
  readonly initialHooksPath: string | null;
  readonly trailingComment?: string;
  readonly script: string;
}): Promise<LockedRunOutcome> {
  const repoDir = await initTempRepo(params.name);
  if (params.initialHooksPath !== null) {
    await runRealGit(
      sandbox.realGitPath,
      repoDir,
      ["config", "core.hooksPath", params.initialHooksPath],
      sandbox.env,
    );
  }
  if (params.trailingComment !== undefined) {
    await appendFile(join(repoDir, ".git", "config"), params.trailingComment, "utf8");
  }
  const beforeBytes = await lockRepoConfig(repoDir);
  const outcome = await runShellScript(repoDir, params.script);
  const afterBytes = await readFile(join(repoDir, ".git", "config"));
  const lockText = await readFile(join(repoDir, ".git", "config.lock"), "utf8");
  return { ...outcome, beforeBytes, afterBytes, lockText };
}

beforeEach(async () => {
  const rawRoot = await mkdtemp(join(tmpdir(), "orca-prepare-hooks-"));
  const rootDir = await realpath(rawRoot);
  const homeDir = join(rootDir, "home");
  await mkdir(join(homeDir, ".config"), { recursive: true });
  const globalConfigPath = join(rootDir, "global.gitconfig");
  await writeFile(globalConfigPath, "", "utf8");
  const tools = await createIsolatedToolBin({
    dir: join(rootDir, "bin"),
    hostEnv: process.env,
    includeGit: true,
  });
  if (tools.realGitPath === null) {
    throw new Error("测试环境未找到真 git");
  }
  sandbox = {
    rootDir,
    realGitPath: tools.realGitPath,
    globalConfigPath,
    env: buildIsolatedGitEnv({
      binDir: tools.binDir,
      homeDir,
      globalConfigPath,
      ceilingDir: rootDir,
    }),
  };
  prepareScript = await readPrepareScriptFromPackageJson();
});

afterEach(async () => {
  if (sandbox.rootDir.length > 0) {
    await rm(sandbox.rootDir, { recursive: true, force: true });
  }
});

it("钩子路径已经是 .githooks 且仓库设置只读时，prepare 成功退出且设置文件字节不变", async () => {
  const res = await runOnLockedRepo({
    name: "already-configured-locked",
    initialHooksPath: ".githooks",
    trailingComment: "# keep-exact-bytes\n",
    script: prepareScript,
  });
  expect(res.code, res.stderr).toBe(0);
  expect(res.afterBytes).toEqual(res.beforeBytes);
  expect(res.lockText).toBe(LOCK_MARKER);
});

it.each([
  { label: "未设置过", initialHooksPath: null },
  { label: "设成了别的值", initialHooksPath: ".other-hooks" },
  { label: "设成了包含前缀的其他路径", initialHooksPath: ".githooks-legacy" },
])("钩子路径$label时，prepare 执行后生效值为 .githooks 且不改全局设置", async ({ initialHooksPath }) => {
  const repoDir = await initTempRepo("writable-repo");
  if (initialHooksPath !== null) {
    await runRealGit(
      sandbox.realGitPath,
      repoDir,
      ["config", "core.hooksPath", initialHooksPath],
      sandbox.env,
    );
  }
  expect(await getEffectiveHooksPath(repoDir)).toBe(initialHooksPath);
  const globalBefore = await readFile(sandbox.globalConfigPath);

  const res = await runShellScript(repoDir, prepareScript);

  expect(res.code, res.stderr).toBe(0);
  expect(await getEffectiveHooksPath(repoDir)).toBe(".githooks");
  expect(await readFile(sandbox.globalConfigPath)).toEqual(globalBefore);
});

it.each([
  { label: "未设置过", initialHooksPath: null },
  { label: "设成了别的值", initialHooksPath: ".other-hooks" },
])("钩子路径$label且设置文件写不进去时，prepare 非零退出并输出锁失败原因", async ({ initialHooksPath }) => {
  const res = await runOnLockedRepo({
    name: "unwritable-repo",
    initialHooksPath,
    script: prepareScript,
  });
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("could not lock config file");
  expect(res.stderr).toContain("File exists");
  expect(res.afterBytes).toEqual(res.beforeBytes);
  expect(res.lockText).toBe(LOCK_MARKER);
});

it("不在 git 仓库里执行时，prepare 什么都不做、不报错，且往上找不到任何仓库", async () => {
  const outsideParent = join(sandbox.rootDir, "outside");
  const outsideDir = join(outsideParent, "plain-dir");
  await mkdir(outsideDir, { recursive: true });

  const probe = await spawnCommand({
    bin: sandbox.realGitPath,
    args: ["rev-parse", "--git-dir"],
    cwd: outsideDir,
    env: sandbox.env,
  });
  expect(probe.code).not.toBe(0);

  const globalBefore = await readFile(sandbox.globalConfigPath);
  const res = await runShellScript(outsideDir, prepareScript);

  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toBe("");
  expect(res.stderr).toBe("");
  expect(await readdir(outsideDir)).toEqual([]);
  expect(await readdir(outsideParent)).toEqual(["plain-dir"]);
  expect(await readFile(sandbox.globalConfigPath)).toEqual(globalBefore);
});

it("在 git worktree 子工作目录中，未设置或为其他值时写入 .githooks，写不进去时照旧报红", async () => {
  const { mainRepo, worktreeDir } = await initRepoWithWorktree("wt-write");
  expect(await getEffectiveHooksPath(worktreeDir)).toBeNull();

  const fromUnset = await runShellScript(worktreeDir, prepareScript);
  expect(fromUnset.code, fromUnset.stderr).toBe(0);
  expect(await getEffectiveHooksPath(worktreeDir)).toBe(".githooks");

  await runRealGit(
    sandbox.realGitPath,
    mainRepo,
    ["config", "core.hooksPath", ".other-hooks"],
    sandbox.env,
  );
  const fromOther = await runShellScript(worktreeDir, prepareScript);
  expect(fromOther.code, fromOther.stderr).toBe(0);
  expect(await getEffectiveHooksPath(worktreeDir)).toBe(".githooks");

  await runRealGit(
    sandbox.realGitPath,
    mainRepo,
    ["config", "--unset", "core.hooksPath"],
    sandbox.env,
  );
  const beforeBytes = await lockRepoConfig(mainRepo);
  const blocked = await runShellScript(worktreeDir, prepareScript);
  expect(blocked.code).not.toBe(0);
  expect(blocked.stderr).toContain("could not lock config file");
  expect(blocked.stderr).toContain("File exists");
  expect(await readFile(join(mainRepo, ".git", "config"))).toEqual(beforeBytes);
});

it("在 git worktree 子工作目录中，主仓库钩子路径已是 .githooks 且设置只读时，prepare 成功且主仓库设置字节不变", async () => {
  const { mainRepo, worktreeDir } = await initRepoWithWorktree("wt-readonly");
  await runRealGit(
    sandbox.realGitPath,
    mainRepo,
    ["config", "core.hooksPath", ".githooks"],
    sandbox.env,
  );
  await appendFile(join(mainRepo, ".git", "config"), "# keep-worktree-bytes\n", "utf8");
  const beforeBytes = await lockRepoConfig(mainRepo);

  const res = await runShellScript(worktreeDir, prepareScript);

  expect(res.code, res.stderr).toBe(0);
  expect(await readFile(join(mainRepo, ".git", "config"))).toEqual(beforeBytes);
  expect(await readFile(join(mainRepo, ".git", "config.lock"), "utf8")).toBe(LOCK_MARKER);
});

it("埋错校验：去掉先看直接写会让已配好且只读场景报红，吞掉写失败会让未配且只读场景漏过", async () => {
  const withoutCheck = await runOnLockedRepo({
    name: "fault-no-precheck",
    initialHooksPath: ".githooks",
    trailingComment: "# fault-check\n",
    script: "git config core.hooksPath .githooks",
  });
  expect(withoutCheck.code).not.toBe(0);
  expect(withoutCheck.stderr).toContain("could not lock config file");

  const swallowedExitCode = await runOnLockedRepo({
    name: "fault-swallow-exit",
    initialHooksPath: null,
    script: `(${prepareScript}) || true`,
  });
  expect(swallowedExitCode.code).toBe(0);

  const swallowedStderr = await runOnLockedRepo({
    name: "fault-swallow-stderr",
    initialHooksPath: null,
    script: `(${prepareScript}) 2>/dev/null`,
  });
  expect(swallowedStderr.code).not.toBe(0);
  expect(swallowedStderr.stderr).toBe("");
});
