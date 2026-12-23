// #1547：扫「真改过哪些文件」用到的命令。只看不动：除了 fetch，只用不写索引、不写对象库的命令。
// `git diff <提交>` 和 `git status` 会顺手重写索引，这里用 diff-index、ls-files、hash-object（不带 -w）。
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrExecResult } from "../adapters/herdr-types.ts";
import type { GcRulesDeps } from "./work-group-gc-exec.ts";
import { FETCH_TIMEOUT_SECONDS, SHORT_GIT_TIMEOUT_SECONDS, buildExecParams, formatExecFailure } from "./work-group-worktree-helpers.ts";

export type ScanFailureReason = "offline" | "timed_out" | "command_failed";

/** 没查成：整台机器报「查不到」。`message` 只说哪一步、怎么结束的，不带命令打印的内容。 */
export class ScanFailure extends Error {
  readonly reason: ScanFailureReason;

  constructor(reason: ScanFailureReason, detail: string) {
    super(detail);
    this.name = "ScanFailure";
    this.reason = reason;
  }
}

const OFFLINE_CODES: ReadonlySet<string> = new Set(["machine_offline", "unreachable"]);
const TIMEOUT_CODES: ReadonlySet<string> = new Set(["machine_timeout", "timeout"]);

function reasonOfThrown(code: string): ScanFailureReason {
  if (OFFLINE_CODES.has(code)) return "offline";
  return TIMEOUT_CODES.has(code) ? "timed_out" : "command_failed";
}

export interface MachineShell {
  /** 跑一条命令；退出码不在 `accept` 里、超时、输出被截断都抛 `ScanFailure`。 */
  readonly run: (label: string, argv: readonly string[], options?: { readonly accept?: readonly number[]; readonly timeoutSeconds?: number }) => Promise<HerdrExecResult>;
  /** 给现有的共用检查用：它们只回一句话，原因记在这里，由 `fail` 取。 */
  readonly deps: GcRulesDeps;
  readonly fail: (detail: string) => ScanFailure;
}

export function machineShell(deps: GcRulesDeps, machine: string): MachineShell {
  let seen: ScanFailureReason = "command_failed";
  const execOnMachine: GcRulesDeps["client"]["execOnMachine"] = async (params) => {
    try {
      const res = await deps.client.execOnMachine(params);
      if (res.timed_out) seen = "timed_out";
      return res;
    } catch (err: unknown) {
      seen = reasonOfThrown(failureCode(err));
      throw err;
    }
  };
  const run: MachineShell["run"] = async (label, argv, options = {}) => {
    let res: HerdrExecResult;
    try {
      res = await execOnMachine(buildExecParams(machine, argv, options.timeoutSeconds ?? SHORT_GIT_TIMEOUT_SECONDS));
    } catch (err: unknown) {
      const code = failureCode(err);
      throw new ScanFailure(reasonOfThrown(code), `${label} could not run on machine "${machine}": ${code}`);
    }
    if (res.timed_out) throw new ScanFailure("timed_out", formatExecFailure(label, machine, res));
    if (!(options.accept ?? [0]).includes(res.code ?? -1)) throw new ScanFailure("command_failed", formatExecFailure(label, machine, res));
    if (res.truncated) throw new ScanFailure("command_failed", `${label} output was truncated on machine "${machine}"`);
    return res;
  };
  return { run, deps: { client: { execOnMachine } }, fail: (detail) => new ScanFailure(seen, detail) };
}

/** `dir` 里跑一条 git。不起 fsmonitor，路径一律按字面认。 */
export async function gitOut(shell: MachineShell, dir: string, args: readonly string[]): Promise<string> {
  const res = await shell.run(`git ${args[0] ?? ""}`, ["git", "-C", dir, "-c", "core.fsmonitor=false", "--literal-pathspecs", ...args]);
  return res.stdout.toString("utf8");
}

const nulFields = (text: string): readonly string[] => text.split("\0").filter((field) => field.length > 0);

/** `--raw -z` 的一条：改之前和之后的模式、对象号。没有这个文件时对象号全是 0。 */
export interface RawEntry { readonly path: string; readonly fromMode: string; readonly fromOid: string; readonly toMode: string; readonly toOid: string }

// 只认自己那一行：路径可以以 `:` 开头，log 按本机配置还可能在前面多打几行。认出一条就连后面的路径一起拿走。
const RAW_META = /(?:^|\n):(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*$/u;

function parseRaw(text: string): readonly RawEntry[] {
  const fields = text.split("\0").values();
  const entries: RawEntry[] = [];
  for (const field of fields) {
    const [, fromMode, toMode, fromOid, toOid] = RAW_META.exec(field) ?? [];
    if (fromMode === undefined || toMode === undefined || fromOid === undefined || toOid === undefined) continue;
    const path = fields.next();
    if (path.done !== true) entries.push({ path: path.value, fromMode, fromOid, toMode, toOid });
  }
  return entries;
}

export const isAbsentOid = (oid: string): boolean => /^0+$/u.test(oid);

/** 一条历史里每个路径出现过的内容（删掉记成全 0）。 */
export type PathVersions = ReadonlyMap<string, ReadonlyMap<string, string>>;

async function readHistory(shell: MachineShell, repoPath: string, walk: HistoryWalk, range: string): Promise<PathVersions> {
  const out = await gitOut(shell, repoPath, ["log", walk, "--no-renames", "--raw", "--no-abbrev", "-z", "--format=", range]);
  const versions = new Map<string, Map<string, string>>();
  for (const { path, toMode, toOid } of parseRaw(out)) {
    const known = versions.get(path) ?? new Map<string, string>();
    known.set(toOid, toMode);
    versions.set(path, known);
  }
  return versions;
}

/** 主干按第一父提交走，看它每一步是什么样；分支跳过合并提交，只看它自己写的（把主干合进来的那些不算它写过）。 */
type HistoryWalk = "--first-parent" | "--no-merges";

/** 同一次扫描里，同样两个提交之间的东西只读一次。 */
export interface RepoReader {
  readonly shell: MachineShell;
  readonly repoPath: string;
  readonly trunk: string;
  readonly history: (walk: HistoryWalk, from: string, to: string) => Promise<PathVersions>;
  /** 从 `base` 到主干，主干上变了的文件。 */
  readonly trunkChanges: (base: string) => Promise<ReadonlyMap<string, RawEntry>>;
}

function memo<T>(load: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const known = new Map<string, Promise<T>>();
  return (key) => {
    const found = known.get(key) ?? load(key);
    known.set(key, found);
    return found;
  };
}

export function repoReader(shell: MachineShell, repoPath: string, trunk: string): RepoReader {
  const walks = {
    "--first-parent": memo((range) => readHistory(shell, repoPath, "--first-parent", range)),
    "--no-merges": memo((range) => readHistory(shell, repoPath, "--no-merges", range)),
  };
  const trunkChanges = memo(async (base) => {
    const out = await gitOut(shell, repoPath, ["diff-tree", "-r", "-z", "--no-renames", "--no-abbrev", base, trunk]);
    return new Map(parseRaw(out).map((entry) => [entry.path, entry]));
  });
  return { shell, repoPath, trunk, history: (walk, from, to) => walks[walk](`${from}..${to}`), trunkChanges };
}

/** 问 origin 默认分支是哪条，再取回来；返回主干现在的提交号。 */
export async function fetchTrunk(shell: MachineShell, repoPath: string): Promise<string> {
  const remote = await gitOut(shell, repoPath, ["ls-remote", "--symref", "origin", "HEAD"]);
  const trunk = /^([0-9a-f]{40,64})\tHEAD$/mu.exec(remote)?.[1];
  if (trunk === undefined) throw new ScanFailure("command_failed", "origin did not say which commit its default branch is at");
  await shell.run("git fetch", ["git", "-C", repoPath, "fetch", "--quiet", "--no-tags", "--no-auto-maintenance", "--no-recurse-submodules", "origin"], { timeoutSeconds: FETCH_TIMEOUT_SECONDS });
  return trunk;
}

/** 两个提交的分叉点；没有共同历史就是 null。 */
export async function mergeBase(shell: MachineShell, repoPath: string, a: string, b: string): Promise<string | null> {
  const res = await shell.run("git merge-base", ["git", "-C", repoPath, "merge-base", a, b], { accept: [0, 1] });
  return res.code === 0 ? res.stdout.toString("utf8").trim() : null;
}

/** 目录里跟 `base` 可能不一样的已跟踪文件（时间变了、内容没变的也会在里面），和没跟踪、没忽略的文件。 */
export async function readCandidates(shell: MachineShell, worktreePath: string, base: string): Promise<{ readonly tracked: readonly RawEntry[]; readonly untracked: readonly string[] }> {
  const [tracked, untracked] = await Promise.all([
    gitOut(shell, worktreePath, ["diff-index", "-z", "--no-renames", "--no-abbrev", base]),
    gitOut(shell, worktreePath, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  return { tracked: parseRaw(tracked), untracked: nulFields(untracked) };
}

/** 磁盘上现在是什么：`mode` 为 null 就是没有这个文件。 */
interface DiskEntry { readonly mode: string | null; readonly oid: string }

// 文件名只走参数，换行、空格都不怕。`KIND_SCRIPT` 按参数顺序每个路径答一个模式，目录里没有这个文件答 `-`。
const LINK_AND_DIR_SCRIPT = `set -e
cd "$1"; shift
for p; do
  if [ -L "./$p" ]; then t=$(readlink "./$p"); printf %s "$t" | git hash-object --stdin
  else git -C "./$p" rev-parse HEAD; fi
done
`;

const KIND_SCRIPT = `set -e
cd "$1"; shift
for p; do
  if [ -L "./$p" ]; then echo 120000
  elif [ -f "./$p" ]; then if [ -x "./$p" ]; then echo 100755; else echo 100644; fi
  elif [ -e "./$p/.git" ]; then echo 160000
  else echo -; fi
done
`;

const MAX_ARGS_BYTES = 60_000;

function chunked(paths: readonly string[]): readonly (readonly string[])[] {
  const chunks: string[][] = [];
  let size = MAX_ARGS_BYTES;
  for (const path of paths) {
    const bytes = Buffer.byteLength(path) + 1;
    if (size + bytes > MAX_ARGS_BYTES) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)?.push(path);
    size += bytes;
  }
  return chunks;
}

async function outputLines(shell: MachineShell, label: string, argv: readonly string[], expected: number): Promise<readonly string[]> {
  const lines = (await shell.run(label, argv)).stdout.toString("utf8").split("\n").filter((line) => line.length > 0);
  if (lines.length !== expected) throw new ScanFailure("command_failed", `${label} answered for a different number of files`);
  return lines;
}

/** 磁盘上每个路径现在的模式和对象号（不写对象库）。一批文件只起一次 hash-object。 */
export async function readDisk(shell: MachineShell, worktreePath: string, paths: readonly string[]): Promise<ReadonlyMap<string, DiskEntry>> {
  const found = new Map<string, DiskEntry>();
  for (const chunk of chunked(paths)) {
    const modes = await outputLines(shell, "file kind check", ["sh", "-c", KIND_SCRIPT, "sh", worktreePath, ...chunk], chunk.length);
    const entries = chunk.map((path, at) => ({ path, mode: modes[at] ?? "-" }));
    const files = entries.filter(({ mode }) => mode === "100644" || mode === "100755").map(({ path }) => path);
    const others = entries.filter(({ mode }) => mode === "120000" || mode === "160000").map(({ path }) => path);
    const fileOids = files.length === 0 ? [] : await outputLines(shell, "git hash-object", ["git", "-C", worktreePath, "hash-object", "--", ...files], files.length);
    const otherOids = others.length === 0 ? [] : await outputLines(shell, "git hash-object", ["sh", "-c", LINK_AND_DIR_SCRIPT, "sh", worktreePath, ...others], others.length);
    const oids = new Map([...files.map((path, at) => [path, fileOids[at] ?? ""] as const), ...others.map((path, at) => [path, otherOids[at] ?? ""] as const)]);
    for (const { path, mode } of entries) found.set(path, { mode: mode === "-" ? null : mode, oid: oids.get(path) ?? "" });
  }
  return found;
}

// 依次拿主干上出现过的每个版本做三方合并：合出来跟那个版本一样，说明目录里的改动那时已经全在主干里了。
// 合并的中间结果放在临时目录里，不碰仓库。
const CONTAINED_SCRIPT = `set -e
cd "$1"; file="./$2"; base=$3; shift 3
tmp=$(mktemp -d)
trap 'rm -f "$tmp/base" "$tmp/theirs" "$tmp/merged"; rmdir "$tmp"' EXIT
git cat-file blob "$base" > "$tmp/base"
for version; do
  git cat-file blob "$version" > "$tmp/theirs"
  if git merge-file -p -q "$tmp/theirs" "$tmp/base" "$file" > "$tmp/merged" 2>/dev/null && cmp -s "$tmp/theirs" "$tmp/merged"; then echo contained; exit 0; fi
done
echo new
`;

export async function isContained(shell: MachineShell, worktreePath: string, path: string, baseOid: string, versions: readonly string[]): Promise<boolean> {
  const res = await shell.run("merged content check", ["sh", "-c", CONTAINED_SCRIPT, "sh", worktreePath, path, baseOid, ...versions]);
  return res.stdout.toString("utf8").trim() === "contained";
}
