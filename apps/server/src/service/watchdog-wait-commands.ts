import { basename } from "node:path";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { scrubHomePaths, truncateUtf16Safe } from "../adapters/path-scrubber.ts";
import type { TreeProcess } from "../adapters/process-cpu-probe.ts";

interface WaitCommandRule {
  /** Shown as evidence; never carries arguments, which may be private. */
  readonly name: string;
  /** File names of the program or script. */
  readonly programs: readonly string[];
  /** Leading positional arguments. */
  readonly subcommand?: readonly string[];
  /** At least one of these arguments must be present. */
  readonly anyFlag?: readonly string[];
  /** The command queues first, then runs its payload under this program; only the queueing part is a wait. */
  readonly payloadRunsUnder?: string;
}

/** Commands seen in real sessions whose name and arguments say what is being waited for. */
const WAIT_COMMAND_RULES: readonly WaitCommandRule[] = [
  { name: "orca-heavy", programs: ["orca-heavy"], payloadRunsUnder: "flock" },
  { name: "hc wait", programs: ["hc"], subcommand: ["wait"] },
  { name: "gh run watch", programs: ["gh"], subcommand: ["run", "watch"] },
  { name: "gh pr checks --watch", programs: ["gh"], subcommand: ["pr", "checks"], anyFlag: ["--watch", "--watch=true"] },
  { name: "merge-when-green", programs: ["merge-when-green", "merge-when-green.sh", "merge-when-green.py"] },
];

/** Programs that run the script named by their first argument, with or without a version suffix. */
const INTERPRETER_PATTERN = /^(?:sh|bash|dash|zsh|python(?:\d+(?:\.\d+)*)?)$/u;
/** Flags that may stand before the subcommand and take the next argument as their value. */
const VALUE_FLAGS: ReadonlySet<string> = new Set(["-R", "--repo"]);

interface Invocation {
  readonly program: string;
  readonly args: readonly string[];
}

/** Looks through `bash script args…`; an interpreter given flags such as `-c` runs text, not a named script. */
function parseInvocation(argv: readonly string[]): Invocation {
  const [first = "", ...args] = argv;
  const program = basename(first);
  const [script, ...scriptArgs] = args;
  return INTERPRETER_PATTERN.test(program) && script !== undefined && !script.startsWith("-")
    ? { program: basename(script), args: scriptArgs }
    : { program, args };
}

function positionals(args: readonly string[]): readonly string[] {
  return args.filter((arg, idx) => !arg.startsWith("-") && !VALUE_FLAGS.has(args[idx - 1] ?? ""));
}

function matchesInvocation(rule: WaitCommandRule, { program, args }: Invocation): boolean {
  if (!rule.programs.includes(program)) return false;
  const leading = positionals(args);
  if (rule.subcommand?.every((word, idx) => leading[idx] === word) === false) return false;
  return rule.anyFlag === undefined || rule.anyFlag.some((flag) => args.includes(flag));
}

function hasPayload(owner: TreeProcess, runner: string, processes: readonly TreeProcess[]): boolean {
  return processes.some((candidate) =>
    candidate.ppid === owner.pid && parseInvocation(candidate.argv).program === runner &&
    processes.some((child) => child.ppid === candidate.pid));
}

/** Name of the first known waiting command in a process tree, or null. */
export function findWaitCommand(processes: readonly TreeProcess[]): string | null {
  for (const candidate of processes) {
    const invocation = parseInvocation(candidate.argv);
    const rule = WAIT_COMMAND_RULES.find((entry) => matchesInvocation(entry, invocation));
    if (rule === undefined) continue;
    if (rule.payloadRunsUnder !== undefined && hasPayload(candidate, rule.payloadRunsUnder, processes)) continue;
    return rule.name;
  }
  return null;
}

const MAX_TASK_DESCRIPTION_LENGTH = 80;

/** The description may turn out to be a whole command, so only a short, scrubbed first line is kept. */
function shortenDescription(title: string): string {
  const [firstLine = ""] = scrubHomePaths(title).trim().split(/[\r\n]/u);
  return truncateUtf16Safe(firstLine, MAX_TASK_DESCRIPTION_LENGTH).trim();
}

/** 后台任务只有这两个词算结束。 */
const BACKGROUND_TASK_ENDED: ReadonlySet<HerdrStatus["state"]> = new Set(["done", "error"]);

/**
 * 后台记录里还有哪些条目没结束（不是 `done` 或 `error`）。
 * 传 `trustedApp` 时只采信该程序报的记录（巡检用：避免别的程序留下的旧记录豁免静默超时）；
 * 不传时从严，任何未结束条目都算（收人与看板用）。
 */
export function listActiveBackgroundRecords(
  records: HerdrTerminal["records"],
  options?: { readonly trustedApp?: string },
): readonly (readonly [string, HerdrStatus])[] {
  return Object.entries(records ?? {}).filter(([, record]) => {
    if (options?.trustedApp !== undefined && record.app !== options.trustedApp) return false;
    return !BACKGROUND_TASK_ENDED.has(record.state);
  });
}

/** 判断 `records` 里是否还有未结束的后台任务。 */
export function hasActiveBackgroundRecords(
  records: HerdrTerminal["records"],
  options?: { readonly trustedApp?: string },
): boolean {
  return listActiveBackgroundRecords(records, options).length > 0;
}

/**
 * Claude Code reports each background command as a record of its terminal and drops the record when the
 * command ends, so a listed one still in `working` is running, on whichever machine. Other programs may
 * leave old records behind, so theirs are not trusted. Returns shortened descriptions, or ids where there is none.
 */
export function findBackgroundTasks({ records }: Pick<HerdrTerminal, "records">): readonly string[] {
  return listActiveBackgroundRecords(records, { trustedApp: "claude-code" }).flatMap(([id, { state, title }]) => {
    if (state !== "working") return [];
    const description = shortenDescription(title ?? "");
    return [description.length > 0 ? description : id];
  });
}
