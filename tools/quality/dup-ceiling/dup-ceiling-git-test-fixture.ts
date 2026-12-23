// 重复率记录的测试用：本地裸仓库当远端，真跑 PATH 里的 git，不连任何真远端。
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";

/** 引用名和文件名在测试里另写一份：换了名字，主干上已有的记录就读不到了，得有测试拦着。 */
export const RECORD_REF = "refs/orca-board/lowest-test-dup";
const RECORD_FILE = "lowest-test-dup.json";
const RIVAL_REF = "refs/rival/pending";

/**
 * 把本进程的主目录换成 home，之后起的 git（夹具的、被测代码的、子命令里的）都继承它。
 * 本机的推送检查会按 CLAUDE_CONFIG_DIR、HOME、XDG_* 去读真对话、建原话库，只换 HOME 挡不住，所以几个一起去掉；
 * 凡是会推送的测试都从这里过，不靠跑的人自己清环境。用完由测试在 afterEach 里 vi.unstubAllEnvs() 还原。
 */
export function stubFreshHome(home: string): void {
  vi.stubEnv("HOME", home);
  for (const key of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) vi.stubEnv(key, undefined);
}

export interface GitRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function tryGit(cwd: string, args: readonly string[], stdin?: string): Promise<GitRun> {
  return spawnCommand({ bin: "git", args, cwd, env: process.env, ...(stdin === undefined ? {} : { stdin }) });
}

export async function git(cwd: string, args: readonly string[], stdin?: string): Promise<string> {
  const res = await tryGit(cwd, args, stdin);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} 失败（${String(res.code)}）：${res.stderr}`);
  return res.stdout.trim();
}

export interface RecordHub {
  /** 临时根目录，里面有 home/（空的）、hub.git、work。 */
  readonly root: string;
  readonly hub: string;
  readonly work: string;
}

/**
 * hub 是裸仓库，work 是 origin 指向它的工作仓库。work 里没配提交人，还要求必须明写：
 * GitHub 的机器上就没有，写记录的代码得自己带上。建之前先换好主目录（见 stubFreshHome）。
 */
export async function createRecordHub(): Promise<RecordHub> {
  const root = await mkdtemp(join(tmpdir(), "orca-dup-record-"));
  const hub = join(root, "hub.git");
  const work = join(root, "work");
  await mkdir(join(root, "home"));
  stubFreshHome(join(root, "home"));
  await git(root, ["init", "-q", "--bare", "-b", "main", hub]);
  await git(root, ["init", "-q", "-b", "main", work]);
  await linkOrigin(work, hub);
  return { root, hub, work };
}

export async function linkOrigin(repo: string, hub: string): Promise<void> {
  await git(repo, ["remote", "add", "origin", hub]);
  await git(repo, ["config", "user.useConfigOnly", "true"]);
}

function importStream(ref: string, file: string, text: string): string {
  const size = String(Buffer.byteLength(text));
  return [
    "feature force",
    `commit ${ref}`,
    "committer Dup Record Test <dup-record@example.invalid> 1766400000 +0000",
    "data 4",
    "seed",
    `M 100644 inline ${file}`,
    `data ${size}`,
    text,
    "",
  ].join("\n");
}

/** 直接在远端放好一份记录，text 原样写进去。 */
export async function plantRecord(hub: string, text: string, file: string = RECORD_FILE): Promise<void> {
  await git(hub, ["fast-import"], importStream(RECORD_REF, file, text));
}

export const recordText = (percentage: number): string => `{"percentage":${String(percentage)}}\n`;

/** 远端上那个引用现在指着谁；没有这个引用是空串。 */
export async function recordOid(hub: string): Promise<string> {
  return git(hub, ["for-each-ref", "--format=%(objectname)", RECORD_REF]);
}

export async function recordOnHub(hub: string): Promise<string> {
  return git(hub, ["cat-file", "blob", `${RECORD_REF}:${RECORD_FILE}`]);
}

/**
 * 让「另一次合入」正好插在中间：work 读完记录、真正推上去之前，远端的记录先被换成 rivalPercentage。
 * 靠 git 自己的 remote.origin.receivepack 配置，在收推送的程序启动前先改引用，只插一次，先后顺序不靠运气。
 */
export async function interposeRivalWrite(target: RecordHub, rivalPercentage: number): Promise<void> {
  await git(target.hub, ["fast-import"], importStream(RIVAL_REF, RECORD_FILE, recordText(rivalPercentage)));
  const rivalOid = await git(target.hub, ["rev-parse", RIVAL_REF]);
  const script = join(target.root, "receive-pack-after-rival.sh");
  await writeExecutableScript(script, [
    "#!/bin/sh",
    `marker='${join(target.root, "rival-written")}'`,
    'if [ ! -e "$marker" ]; then',
    `  : > "$marker"`,
    `  git -C '${target.hub}' update-ref ${RECORD_REF} ${rivalOid} || exit 1`,
    "fi",
    'exec git-receive-pack "$@"',
    "",
  ].join("\n"));
  await git(target.work, ["config", "remote.origin.receivepack", script]);
}

/** 在 repo 里放一份只有 threshold 的 jscpd-tests.json，给「读文件里的数」用。 */
export async function writeFileThreshold(repo: string, threshold: number): Promise<void> {
  const dir = join(repo, "tools", "quality");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "jscpd-tests.json"), `${JSON.stringify({ threshold })}\n`, "utf8");
}
