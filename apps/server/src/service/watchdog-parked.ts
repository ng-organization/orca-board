/**
 * A Claude turn that has ended and only waits for its own background commands leaves the screen
 * still for as long as they run. This reads that screen and counts the processes behind it, so the
 * engine can tell a healthy wait from one that will never wake the terminal.
 */
import { basename } from "node:path";
import type { TreeProcess } from "../adapters/process-cpu-probe.ts";

export interface ParkedWait {
  /** Background commands the screen says are still running. */
  readonly onScreen: number;
  /** Running direct children of the Claude process; null when the processes cannot be read. */
  readonly alive: number | null;
}

/** Anything else still running ("1 agent", "2 monitors") is not recognised and must not match. */
const DONE_LINE_PATTERN = /^\S \S+ for [\dhms ]+ · done [^·]+ · (\d+) shells? still running$/u;
const INPUT_BOX_RULE_PATTERN = /^[─━]{20,}$/u;
/** A session named with `/rename` or `--name` has its name set into the rule above the input box, never the one below. */
const NAMED_RULE_PATTERN = /^[─━]{4,} \S.* [─━]+$/u;
/** Claude Code right-aligns its grey hints ("new task? /clear …") between the done line and the input box. */
const RIGHT_ALIGNED_HINT_PATTERN = /^\s{40,}\S/u;
const INPUT_PROMPT = "❯";
/** Keeps the Mac awake while Claude works; it is not a background command. */
const SLEEP_GUARD_PROGRAM = "caffeinate";
const CLAUDE_PROGRAM = "claude";
const NODE_PROGRAM = "node";

/** The number of background commands on a finished turn right above the input box, otherwise null. */
export function readParkedShellCount(screenLines: readonly string[]): number | null {
  const lines = screenLines.map((line) => line.trimEnd()).filter((line) => line.length > 0 && !RIGHT_ALIGNED_HINT_PATTERN.test(line));
  const boxBottom = lines.findLastIndex((line) => INPUT_BOX_RULE_PATTERN.test(line));
  const boxTop = lines.slice(0, Math.max(0, boxBottom)).findLastIndex((line) => INPUT_BOX_RULE_PATTERN.test(line) || NAMED_RULE_PATTERN.test(line));
  if (boxTop <= 0 || lines[boxTop + 1]?.startsWith(INPUT_PROMPT) !== true) return null;
  const count = DONE_LINE_PATTERN.exec(lines[boxTop - 1] ?? "")?.[1];
  return count === undefined ? null : Number(count);
}

function isClaude({ argv }: TreeProcess): boolean {
  const [program = "", script = ""] = argv;
  if (basename(program) === CLAUDE_PROGRAM) return true;
  return basename(program) === NODE_PROGRAM && (basename(script) === CLAUDE_PROGRAM || script.includes("/@anthropic-ai/claude-code/"));
}

/**
 * The Claude process nearest to the terminal's root, which may be a launcher around it. A process
 * whose command line cannot be read might be that Claude, so the search gives up there.
 * `processes` are in breadth-first order from the root.
 */
function findClaude(processes: readonly TreeProcess[], rootPid: number): TreeProcess | null {
  const reached = new Set<number>();
  for (const candidate of processes) {
    if (candidate.pid !== rootPid && !reached.has(candidate.ppid)) continue;
    if (candidate.argv.length === 0) return null;
    if (isClaude(candidate)) return candidate;
    reached.add(candidate.pid);
  }
  return null;
}

/**
 * Running direct children of Claude. Only direct ones: a shell running a single command becomes that
 * command, so looking for shells would miss it, and grandchildren belong to the same command.
 */
export function countBackgroundProcesses(processes: readonly TreeProcess[], rootPid: number | null): number | null {
  if (rootPid === null) return null;
  const claude = findClaude(processes, rootPid);
  if (claude === null) return null;
  return processes.filter(({ ppid, argv }) => ppid === claude.pid && basename(argv[0] ?? "") !== SLEEP_GUARD_PROGRAM).length;
}

/** Null unless this is a Claude terminal parked on its background commands. */
export function readParkedWait(params: {
  readonly aiProgram: string;
  readonly screenLines: readonly string[];
  /** Running processes of the terminal's tree; empty when they were not measured. */
  readonly processes: readonly TreeProcess[];
  readonly rootPid: number | null;
}): ParkedWait | null {
  if (params.aiProgram !== CLAUDE_PROGRAM) return null;
  const onScreen = readParkedShellCount(params.screenLines);
  return onScreen === null ? null : { onScreen, alive: countBackgroundProcesses(params.processes, params.rootPid) };
}
