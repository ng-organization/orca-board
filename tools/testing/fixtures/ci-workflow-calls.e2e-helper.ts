// #617 验收测试用：把替身记下的 pnpm / node 调用按 package.json scripts 展开（pnpm run a 里再 pnpm run b 也算），
// 认出其中的 vitest 运行与分片参数，并用仓库自己的 vitest（vitest list --filesOnly）算出每次运行实际会跑哪些测试文件。
import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { REPO_ROOT } from "./ci-workflow-scenario.e2e-helper.ts";
import type { JobRun, StepRecord } from "./ci-workflow-jobs.e2e-helper.ts";

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()).default({}) });
const ListSchema = z.array(z.object({ file: z.string(), projectName: z.string().optional() }));
const VITEST_CLI = join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
const PNPM_BUILTINS: ReadonlySet<string> = new Set([
  "install", "i", "add", "exec", "dlx", "remove", "update", "store", "why", "list", "ls", "config", "fetch",
  "rebuild", "prune", "import", "link", "unlink", "audit", "outdated", "pack", "publish", "root", "bin", "env",
  "setup", "create", "init", "patch", "deploy",
]);
const VITEST_BIN_RE = /(?:^|\/)vitest(?:\.m?js)?$/u;
const NON_RUN_SUBCOMMANDS: ReadonlySet<string> = new Set(["list", "bench", "init", "typecheck", "related", "watch", "dev"]);
const LOOSENING_FLAG_RE =
  /^(?:-t|--testNamePattern|--retry|--allowOnly|--testTimeout|--hookTimeout|--config|-c|--root|-r|--dir|-u|--update|--changed)(?:=|$)/u;
const MAX_DEPTH = 8;

let scriptsCache: Readonly<Record<string, string>> | null = null;

function packageScripts(): Readonly<Record<string, string>> {
  scriptsCache ??= parseJson(readFileSync(join(REPO_ROOT, "package.json"), "utf8"), PackageSchema).scripts;
  return scriptsCache;
}

export function packageScriptNames(): readonly string[] {
  return Object.keys(packageScripts());
}

interface ScriptCall {
  readonly name: string;
  readonly args: readonly string[];
}

interface ExpandedCall {
  /** 途经的 package.json 脚本（pnpm run <name> 及其参数），外层在前。 */
  readonly scripts: readonly ScriptCall[];
  /** 展开到底后真正执行的命令。 */
  readonly leaves: readonly (readonly string[])[];
}

function skipFlags(tokens: readonly string[], from: number): number {
  let i = from;
  while (tokens[i]?.startsWith("-") === true) i += 1;
  return i;
}

function pnpmScript(call: readonly string[]): ScriptCall | null {
  const head = skipFlags(call, 1);
  const word = call[head];
  if (word === undefined) return null;
  if (word === "run" || word === "run-script") {
    const at = skipFlags(call, head + 1);
    const name = call[at];
    return name === undefined ? null : { name, args: call.slice(at + 1) };
  }
  return PNPM_BUILTINS.has(word) || !(word in packageScripts()) ? null : { name: word, args: call.slice(head + 1) };
}

/** pnpm run <脚本> 按 package.json 展开（&& 串起来的每段分别展开，额外参数接在最后一段后面，与 pnpm 一致）。 */
export function expandCall(call: readonly string[], depth = 0): ExpandedCall {
  const script = call[0] === "pnpm" && depth < MAX_DEPTH ? pnpmScript(call) : null;
  const command = script === null ? undefined : packageScripts()[script.name];
  if (script === null || command === undefined) return { scripts: [], leaves: [call] };
  const segments = command.split("&&").map((seg) => seg.trim().split(/\s+/u).filter((t) => t.length > 0));
  const last = segments.length - 1;
  const parts = segments.map((tokens, i) => expandCall(i === last ? [...tokens, ...script.args] : tokens, depth + 1));
  return { scripts: [script, ...parts.flatMap((p) => p.scripts)], leaves: parts.flatMap((p) => p.leaves) };
}

/** 是 vitest 运行（vitest run / 不带子命令）就返回 run 之后的参数，否则返回 null。 */
export function vitestRunArgs(leaf: readonly string[]): readonly string[] | null {
  const at = leaf.findIndex((token) => VITEST_BIN_RE.test(token));
  if (at < 0) return null;
  const args = leaf.slice(at + 1);
  if (args[0] === "run") return args.slice(1);
  return args[0] !== undefined && NON_RUN_SUBCOMMANDS.has(args[0]) ? null : args;
}

function optionPart(args: readonly string[]): readonly string[] {
  const end = args.indexOf("--");
  return end < 0 ? args : args.slice(0, end);
}

/** 会放松测试的 vitest 参数（按名字筛、重试、放宽超时、换配置等）；`--` 之后的参数 vitest 不认，不算。 */
export function looseningFlags(args: readonly string[]): readonly string[] {
  return optionPart(args).filter((token) => LOOSENING_FLAG_RE.test(token));
}

/** --shard i/N（`--` 之后的不算，vitest 不认）。 */
function shardOf(args: readonly string[]): { readonly index: number; readonly count: number } | null {
  const opts = optionPart(args);
  const at = opts.findIndex((token) => token === "--shard" || token.startsWith("--shard="));
  const token = opts[at];
  if (token === undefined) return null;
  const value = token === "--shard" ? (opts[at + 1] ?? "") : token.slice("--shard=".length);
  const m = /^(\d+)\/(\d+)$/u.exec(value);
  return m?.[1] === undefined || m[2] === undefined ? null : { index: Number(m[1]), count: Number(m[2]) };
}

export interface ListedFiles {
  /** 「project 名:相对路径」 */
  readonly files: readonly string[];
  readonly error: string | null;
}

/** 用仓库自己的 vitest 列出这组参数实际会跑的测试文件（不跑测试本身）。 */
export function vitestListFiles(args: readonly string[]): ListedFiles {
  const work = mkdtempSync(join(tmpdir(), "orca-acceptance-617-list-"));
  try {
    const out = join(work, "list.json");
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
    const result = spawnSync(process.execPath, [VITEST_CLI, "list", "--filesOnly", `--json=${out}`, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...inherited, CI: "true" },
      timeout: 120_000,
    });
    if (result.status !== 0) {
      const tail = `${result.stdout}\n${result.stderr}`.trim().slice(-600);
      return { files: [], error: `vitest list ${args.join(" ")} 退出码 ${String(result.status)}：${tail}` };
    }
    const entries = parseJson(readFileSync(out, "utf8"), ListSchema);
    return { files: entries.map((e) => `${e.projectName ?? ""}:${relative(REPO_ROOT, e.file)}`), error: null };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** 仓库里 apps/ packages/ tools/ 下全部 *.test.ts(x) 文件（不含 node_modules），相对路径。 */
export function allTestFilesOnDisk(): readonly string[] {
  return globSync("{apps,packages,tools}/**/*.test.{ts,tsx}", {
    cwd: REPO_ROOT,
    exclude: ["**/node_modules/**"],
  }).sort();
}

export function label(run: JobRun): string {
  return run.hasMatrix ? `job ${run.jobId}（矩阵 ${JSON.stringify(run.matrix)}）` : `job ${run.jobId}`;
}

/** 某个 job（矩阵组合）里某一步调的一条命令，及其按 package.json 展开的结果。 */
export interface Call {
  readonly run: JobRun;
  readonly step: StepRecord;
  readonly call: readonly string[];
  readonly expanded: ExpandedCall;
}

/** 一个 job（矩阵组合）里各激活步骤的调用；usableOnly 时只留没 continue-on-error、退出码 0 的。 */
export function callsOf(run: JobRun, usableOnly: boolean): readonly Call[] {
  if (!run.active || (usableOnly && run.continueOnError)) return [];
  return run.steps
    .filter((step) => step.active && (!usableOnly || (!step.continueOnError && step.exitCode === 0)))
    .flatMap((step) => step.calls.map((call) => ({ run, step, call, expanded: expandCall(call) })));
}

export const scriptsOf = (c: Call): readonly string[] => c.expanded.scripts.map((s) => s.name);
export const vitestRunsOf = (c: Call): readonly (readonly string[])[] =>
  c.expanded.leaves.map(vitestRunArgs).filter((args): args is readonly string[] => args !== null);
export const hasToken = (call: readonly string[], suffix: string): boolean => call.some((t) => t.endsWith(suffix));

/** 取 --flag value 或 --flag=value 的值。 */
export function flagValue(args: readonly string[], flag: string): string | null {
  const eq = args.find((a) => a.startsWith(`${flag}=`));
  if (eq !== undefined) return eq.slice(flag.length + 1);
  const at = args.indexOf(flag);
  return at >= 0 ? (args[at + 1] ?? null) : null;
}

function selectedProjects(args: readonly string[]): string {
  const opts = optionPart(args);
  const picked = opts.flatMap((a, i) => {
    if (a === "--project") return [opts[i + 1] ?? ""];
    return a.startsWith("--project=") ? [a.slice("--project=".length)] : [];
  });
  return picked.length === 0 ? "全部" : [...new Set(picked)].sort().join(",");
}

/** 同一个矩阵 job 里、选同一批 project、同一个 N 的 --shard i/N 运行：哪片在哪个组合里跑。 */
interface ShardGroup {
  readonly count: number;
  readonly maxParallel: unknown;
  readonly combosByIndex: Map<number, Set<number>>;
  readonly indicesByCombo: Map<number, Set<number>>;
}

function addTo(map: Map<number, Set<number>>, key: number, value: number): void {
  map.set(key, (map.get(key) ?? new Set<number>()).add(value));
}

/** 把矩阵 job 里跑到 e2e 文件的分片运行按（job、project、N）归组。 */
export function groupE2eShards(
  calls: readonly Call[],
  listed: (args: readonly string[]) => ListedFiles,
): ReadonlyMap<string, ShardGroup> {
  const groups = new Map<string, ShardGroup>();
  for (const c of calls.filter((x) => x.run.hasMatrix)) {
    for (const args of vitestRunsOf(c)) {
      const shard = shardOf(args);
      if (shard === null || !listed(args).files.some((f) => f.startsWith("e2e:"))) continue;
      const key = `job ${c.run.jobId}，--project ${selectedProjects(args)}，--shard ?/${String(shard.count)}`;
      const group = groups.get(key) ?? {
        count: shard.count,
        maxParallel: c.run.maxParallel,
        combosByIndex: new Map<number, Set<number>>(),
        indicesByCombo: new Map<number, Set<number>>(),
      };
      addTo(group.combosByIndex, shard.index, c.run.comboIndex);
      addTo(group.indicesByCombo, c.run.comboIndex, shard.index);
      groups.set(key, group);
    }
  }
  return groups;
}

/** N ≥ 3、1..N 片都有、每个矩阵组合只跑一片、max-parallel 不少于 N。 */
export function isParallelCompleteShardSet(g: ShardGroup): boolean {
  const indices = [...Array(g.count).keys()].map((i) => i + 1);
  const parallelOk = g.maxParallel === undefined || Number(g.maxParallel) >= g.count;
  const onePerCombo = [...g.indicesByCombo.values()].every((set) => set.size === 1);
  return g.count >= 3 && parallelOk && onePerCombo && indices.every((i) => g.combosByIndex.has(i));
}
