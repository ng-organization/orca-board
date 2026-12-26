import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { resolveScriptAuditPaths } from "../../quality/script-audit/script-audit-config.ts";
import { writePrivateFile, type ScriptAuditRecord } from "../../quality/script-audit/script-audit-record.ts";
import { writeFakeGitConfig } from "../../testing/fixtures/fake-git-home.ts";
import {
  buildFakePrivateConfigToml,
  commitTestFile,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import {
  createGuardRepoPair,
  createGuardTempDir,
  removeGuardTempDir,
} from "../../testing/real-program-guard/guard-workspace.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const HOOKS_DIR = join(REPO_ROOT, ".githooks");
export const ZERO_SHA = "0".repeat(40);
/** 只写在夹具仓库的 .gitleaks.toml 里，内置规则认不出：命中它才说明扫描用上了仓库自己的配置。规则里拆成 [w]，免得配置文件自己命中。 */
export const REPO_RULE_WORD = "fixture-repo-only-word";
const REPO_RULE = `  { id = "fixture-repo-rule", regex = '''fixture-repo-only-[w]ord''' },`;
const RULES_START = "\nrules = [\n";

type Env = Readonly<Record<string, string | undefined>>;
type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

/** 推 main 一条分支，网址由测试指定。 */
interface PrePushToUrl {
  readonly url: string;
  readonly newSha: string;
  readonly oldSha: string;
}

export interface HooksTestFixture {
  readonly tempDir: string;
  readonly toolBinDir: string;
  readonly realGitPath: string;
  readonly repoDir: string;
  /** origin 指着的裸仓库，已经有 main。 */
  readonly remoteRepo: string;
  readonly baseSha: string;
  readonly privateConfigPath: string;
  readonly baseEnv: Env;
  readonly git: (args: readonly string[], cwd?: string) => Promise<string>;
  readonly stage: (files: Readonly<Record<string, string | Buffer>>) => Promise<void>;
  readonly commitFile: (fileName: string, content: string, message: string, authorName?: string) => Promise<string>;
  readonly runPreCommit: (env?: Env) => Promise<RunResult>;
  /** 建附注标签，返回标签对象的 sha。 */
  readonly annotatedTag: (name: string, target: string, message: string) => Promise<string>;
  /** 再加一个远端：真的裸仓库，已经有 main。返回它的目录。 */
  readonly addRemote: (name: string) => Promise<string>;
  /** git 推送时交给钩子的网址；remote 是远端名，也可以直接是网址。 */
  readonly pushUrlOf: (remote: string) => Promise<string>;
  /** 给字符串时，它是 git 交给钩子的引用清单，网址取这个远端配的。 */
  readonly runPrePush: (push: string | PrePushToUrl, env?: Env, remoteName?: string) => Promise<RunResult>;
  readonly cleanup: () => Promise<void>;
}

async function writeFiles(dir: string, files: Readonly<Record<string, string | Buffer>>): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, relPath)), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
}

async function stageRepoConfig(git: HooksTestFixture["git"], repoDir: string): Promise<void> {
  const config = await readFile(join(REPO_ROOT, ".gitleaks.toml"), "utf8");
  // 规则写成一个数组后，末尾再追加 [[rules]] 会让 gitleaks 读不了整份配置，只能插进数组里。
  if (!config.includes(RULES_START)) throw new Error("仓库的 .gitleaks.toml 里找不到「rules = [」这一行，夹具的规则没处插");
  await writeFile(join(repoDir, ".gitleaks.toml"), config.replace(RULES_START, () => `${RULES_START}${REPO_RULE}\n`));
  await git(["add", ".gitleaks.toml"]);
}

async function annotatedTag(git: HooksTestFixture["git"], name: string, target: string, message: string): Promise<string> {
  await git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "tag", "-a", name, target, "-m", message]);
  return git(["rev-parse", `refs/tags/${name}`]);
}

async function addRemote(fx: Pick<HooksTestFixture, "tempDir" | "git">, name: string): Promise<string> {
  const dir = join(fx.tempDir, `${name}.git`);
  await mkdir(dir);
  await fx.git(["init", "--bare", "-q", "-b", "main"], dir);
  await fx.git(["remote", "add", name, dir]);
  await fx.git(["push", "-q", name, "main"]);
  return dir;
}

async function runPrePush(
  fx: Pick<HooksTestFixture, "repoDir" | "pushUrlOf">,
  push: string | PrePushToUrl,
  env: Env,
  remoteName: string,
): Promise<RunResult> {
  const { url, stdin } =
    typeof push === "string"
      ? { url: await fx.pushUrlOf(remoteName), stdin: push }
      : { url: push.url, stdin: `refs/heads/main ${push.newSha} refs/heads/main ${push.oldSha}\n` };
  return spawnCommand({ bin: join(HOOKS_DIR, "pre-push"), args: [remoteName, url], cwd: fx.repoDir, env, stdin });
}

/** 本地仓库已提交 .gitleaks.toml，origin 是临时目录里的裸仓库；钩子和扫描都用真 git、真 gitleaks。 */
async function createFixtureWithoutAuditRecord(): Promise<HooksTestFixture> {
  const tempDir = await createGuardTempDir("orca-hooks-scan-");
  const homeDir = join(tempDir, "fake-home");
  await mkdir(homeDir);
  await writeFakeGitConfig(homeDir);
  const privateConfigPath = join(tempDir, "fake-private.toml");
  await writeFile(privateConfigPath, buildFakePrivateConfigToml(), "utf8");
  const { binDir: toolBinDir, realGitPath } = await createIsolatedToolBin({
    dir: join(tempDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
    includeGitleaks: true,
  });
  if (realGitPath === null) throw new Error("测试环境缺少真 git");
  await rm(join(toolBinDir, "node"));
  await writeExecutableScript(
    join(toolBinDir, "node"),
    [
      "#!/usr/bin/env bash",
      'if [[ "${1:-}" == *tools/quality/push/check-push.ts ]]; then',
      "  exit 0",
      "fi",
      `exec ${JSON.stringify(process.execPath)} "$@"`,
      "",
    ].join("\n"),
  );

  const baseEnv: Env = {
    PATH: toolBinDir,
    HOME: homeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ORCA_BOARD_PRIVATE_GITLEAKS: privateConfigPath,
  };
  const { localRepo: repoDir, remoteRepo } = await createGuardRepoPair({ dir: tempDir, realGitPath, env: baseEnv });
  const git: HooksTestFixture["git"] = (args, cwd = repoDir) => runRealGit(realGitPath, cwd, args, baseEnv);
  const pushUrlOf: HooksTestFixture["pushUrlOf"] = (remote) => git(["ls-remote", "--get-url", remote]);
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
  await stageRepoConfig(git, repoDir);
  const baseSha = await commitFile("base.txt", "干净的起点\n", "base");
  await git(["push", "-q", "origin", "main"]);

  return {
    tempDir,
    toolBinDir,
    realGitPath,
    repoDir,
    remoteRepo,
    baseSha,
    privateConfigPath,
    baseEnv,
    git,
    stage: async (files) => {
      await writeFiles(repoDir, files);
      await git(["add", "--", ...Object.keys(files)]);
    },
    commitFile,
    annotatedTag: (name, target, message) => annotatedTag(git, name, target, message),
    runPreCommit: (env = baseEnv) =>
      spawnCommand({ bin: join(HOOKS_DIR, "pre-commit"), args: [], cwd: repoDir, env }),
    addRemote: (name) => addRemote({ tempDir, git }, name),
    pushUrlOf,
    runPrePush: (push, env = baseEnv, remoteName = "origin") => runPrePush({ repoDir, pushUrlOf }, push, env, remoteName),
    cleanup: () => removeGuardTempDir(tempDir),
  };
}

/** 写一份「刚盘点过」的记录，路径由盘点自己的代码按夹具的环境算；算出来不在夹具的临时目录里就报错，绝不写到真目录。 */
async function writeFreshAuditRecord(fx: HooksTestFixture): Promise<void> {
  const { recordFile } = resolveScriptAuditPaths({ env: fx.baseEnv, homeDir: fx.tempDir });
  if (!recordFile.startsWith(`${fx.tempDir}/`)) throw new Error(`盘点记录会落到夹具外面：${recordFile}`);
  const record: ScriptAuditRecord = { version: 1, lastAudit: { at: new Date().toISOString(), scripts: {} }, noticeAt: null };
  await writePrivateFile(recordFile, JSON.stringify(record));
}

/** scriptsJustAudited 默认开：推送钩子里的每周脚本盘点当作刚查过，不出声；要看它第一次跑说什么就传 false。 */
export async function createHooksTestFixture({ scriptsJustAudited = true } = {}): Promise<HooksTestFixture> {
  const fx = await createFixtureWithoutAuditRecord();
  if (scriptsJustAudited) await writeFreshAuditRecord(fx);
  return fx;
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
