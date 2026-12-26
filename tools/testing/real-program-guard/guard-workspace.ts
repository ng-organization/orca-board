import { chmod, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitTestFile, runRealGit, stopGuardProcesses, writeExecutableScript } from "../fixtures/guard-runner.ts";
import { removeReadOnlyTree } from "../fixtures/writable-tree-cleanup.ts";

type GitEnv = Readonly<Record<string, string | undefined>>;

export interface GuardRepoPair {
  readonly remoteRepo: string;
  readonly localRepo: string;
  readonly baseSha: string;
}

interface RepoPairParams {
  readonly dir: string;
  readonly realGitPath: string;
  readonly env: GitEnv;
}

type TreeEntry =
  | { readonly kind: "dir"; readonly name: string; readonly children: readonly TreeEntry[] }
  | {
      readonly kind: "file";
      readonly name: string;
      readonly mode: number;
      readonly content: Buffer;
    };

interface RepoTemplate {
  readonly tree: readonly TreeEntry[];
  readonly baseSha: string;
}

const REMOTE_DIR_NAME = "remote.git";
const LOCAL_DIR_NAME = "local-repo";
const TEMPLATE_PREFIX = "orca-guard-template-";

/** 提交方看 maintenance.auto 和 gc.auto，接收推送的裸仓另看 receive.autogc。 */
const NO_AUTO_MAINTENANCE_CONFIG = [
  "[maintenance]",
  "\tauto = false",
  "[gc]",
  "\tauto = 0",
  "[receive]",
  "\tautogc = false",
  "",
].join("\n");

/** 登记过的临时目录 → 建它时用的前缀（删除时核对目录名）。 */
const registeredDirs = new Map<string, string>();
let repoTemplate: Promise<RepoTemplate> | null = null;

export async function createGuardTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  registeredDirs.set(dir, prefix);
  return dir;
}

/** 只删自己那一个，不动同一进程里别的夹具还在用的目录。 */
export async function removeGuardTempDir(dir: string): Promise<void> {
  const prefix = registeredDirs.get(dir);
  if (prefix === undefined) {
    return;
  }
  await stopGuardProcesses(dir);
  await removeReadOnlyTree(dir, prefix);
  registeredDirs.delete(dir);
}

export async function cleanupGuardTempDirs(): Promise<void> {
  await Promise.all([...registeredDirs.keys()].map(removeGuardTempDir));
}

async function buildRepoPair(params: RepoPairParams): Promise<GuardRepoPair> {
  const { dir, realGitPath, env } = params;
  const remoteRepo = join(dir, REMOTE_DIR_NAME);
  const localRepo = join(dir, LOCAL_DIR_NAME);
  await mkdir(remoteRepo);
  await mkdir(localRepo);
  await runRealGit(realGitPath, remoteRepo, ["init", "--bare", "-q", "-b", "main"], env);
  await runRealGit(realGitPath, localRepo, ["init", "-q", "-b", "main"], env);
  await runRealGit(realGitPath, localRepo, ["remote", "add", "origin", remoteRepo], env);
  const baseSha = await commitTestFile({
    realGitPath,
    repoDir: localRepo,
    env,
    fileName: "README.md",
    content: "初始干净内容\n",
    message: "init",
  });
  await runRealGit(realGitPath, localRepo, ["push", "-q", "-u", "origin", "main"], env);
  return { remoteRepo, localRepo, baseSha };
}

async function readTree(dir: string): Promise<readonly TreeEntry[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return Promise.all(
    entries.map(async (entry): Promise<TreeEntry> => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        return { kind: "dir", name: entry.name, children: await readTree(path) };
      }
      if (!entry.isFile()) {
        throw new Error(`仓库模板里有既不是目录也不是普通文件的东西：${entry.name}`);
      }
      const [content, info] = await Promise.all([readFile(path), stat(path)]);
      return { kind: "file", name: entry.name, mode: info.mode & 0o777, content };
    }),
  );
}

async function writeTree(dir: string, entries: readonly TreeEntry[]): Promise<void> {
  await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.kind === "dir") {
        await mkdir(path);
        await writeTree(path, entry.children);
        return;
      }
      await writeFile(path, entry.content, { flag: "wx" });
      await chmod(path, entry.mode);
    }),
  );
}

/**
 * 建模板时关掉 git 的自动维护：它会留在后台占着锁文件，读模板时可能抄进去，或者读到一半消失。
 * 设置放在仓库外的全局配置里，不会跟着复制出去；不用 `-c`，因为本地推送时它传不到裸仓那一头。
 */
async function buildRepoTemplate(params: Omit<RepoPairParams, "dir">): Promise<RepoTemplate> {
  const dir = await createGuardTempDir(TEMPLATE_PREFIX);
  try {
    const configPath = join(dir, "gitconfig");
    await writeFile(configPath, NO_AUTO_MAINTENANCE_CONFIG, "utf8");
    const reposDir = join(dir, "repos");
    await mkdir(reposDir);
    const { baseSha } = await buildRepoPair({
      dir: reposDir,
      realGitPath: params.realGitPath,
      env: { ...params.env, GIT_CONFIG_GLOBAL: configPath },
    });
    return { tree: await readTree(reposDir), baseSha };
  } finally {
    await removeGuardTempDir(dir);
  }
}

/**
 * 模板读进内存后，盘上那份当场删掉：进程里不留要等到最后才清的目录，
 * 只清自己那份目录的夹具也不会漏下模板。
 */
async function loadRepoTemplate(params: Omit<RepoPairParams, "dir">): Promise<RepoTemplate> {
  repoTemplate ??= buildRepoTemplate(params);
  try {
    return await repoTemplate;
  } catch (err: unknown) {
    repoTemplate = null;
    throw err;
  }
}

export async function createGuardRepoPair(params: RepoPairParams): Promise<GuardRepoPair> {
  const { dir, realGitPath, env } = params;
  const template = await loadRepoTemplate({ realGitPath, env });
  await writeTree(dir, template.tree);
  const remoteRepo = join(dir, REMOTE_DIR_NAME);
  const localRepo = join(dir, LOCAL_DIR_NAME);
  // 索引里记着模板文件的 inode 和时间，复制后要刷新，免得只比对这些的 git 命令误报有改动。
  await Promise.all([
    runRealGit(realGitPath, localRepo, ["remote", "set-url", "origin", remoteRepo], env),
    runRealGit(realGitPath, localRepo, ["update-index", "-q", "--refresh"], env),
  ]);
  return { remoteRepo, localRepo, baseSha: template.baseSha };
}

function quoteForShell(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * 日志格式：每次调用先写参数个数，再逐个写参数，每项以 NUL 结尾
 * （命令行参数里不可能有 NUL，所以换行和空字符串都不会混淆）。
 * `--version` 是守卫用来认 gh 的探测，只回答、不记。
 */
export async function writeRecordingGh(params: {
  readonly path: string;
  readonly logPath: string;
  readonly exitCode?: number;
  readonly stdout?: string;
}): Promise<void> {
  await writeExecutableScript(
    params.path,
    [
      "#!/usr/bin/env bash",
      'if [ "${1:-}" = "--version" ]; then echo "gh version 2.80.0 (test)"; exit 0; fi',
      `printf '%s\\0' "$#" "$@" >> ${quoteForShell(params.logPath)}`,
      `printf '%s' ${quoteForShell(params.stdout ?? "")}`,
      `exit ${String(params.exitCode ?? 0)}`,
      "",
    ].join("\n"),
  );
}

export async function readGhCalls(logPath: string): Promise<string[][]> {
  let log: string;
  try {
    log = await readFile(logPath, "utf8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  const fields = log.split("\0").slice(0, -1);
  const calls: string[][] = [];
  let next = 0;
  while (next < fields.length) {
    const start = next + 1;
    const end = start + Number(fields[next]);
    if (!(end >= start && end <= fields.length)) {
      throw new Error(`假 gh 的调用记录残缺：${logPath}`);
    }
    calls.push(fields.slice(start, end));
    next = end;
  }
  return calls;
}
