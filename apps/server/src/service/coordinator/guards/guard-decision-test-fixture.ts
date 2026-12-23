import type { coordinatorStanding } from "../coordinator-registry.ts";

/*
 * Contract of the module under test.
 *
 * ./guard-decision.ts   decideCoordinatorGuard(event, situation) => decision
 * ./guard-event.ts      the event format, GuardEvent below
 *
 * Pure and synchronous: it stores nothing, reads no file and runs no command. Whatever it cannot know comes in with
 * the situation. How the work is split behind this one entry is up to the implementation.
 *
 * Which guards are on: all three for "current" and "candidate", none for any other standing. With the guards off the
 * answer is always allow, without a message.
 *
 * Commands. Only what the shell would run counts: quoted text, heredoc bodies and comments are data. Commands joined by
 * && || ; | or a newline are looked at one by one, and VAR=value in front of one is skipped. An explicit cd is followed;
 * inside ( ) it ends with the parenthesis.
 * - Changes: redirections to a file, tee, sed -i, perl -i, cp (destination), mv (both ends), rm.
 * - Code reads: cat, head, tail, less, nl, sed -n, awk, grep, rg, git show | diff | log -p | blame | grep, gh pr diff,
 *   and gh api on a .../contents/... path. The two gh reads count wherever they run.
 *   A search (rg, grep -r, git grep) without a target, and a git read without a path, read the directory they run in.
 *   For git a path is what follows `--`, the part after the colon of <rev>:<path>, or the last argument of blame.
 *   A listed reader that names no file and gets its input from a pipe or a heredoc is not a read.
 * - Harmless: orca, every other gh, echo, printf, cd.
 * - Any other program is unknown, and so is every target that cannot be told: one with a $ or a backtick outside
 *   single quotes, one that starts with ~, and a relative one after a cd to such a place, `cd -` or a bare cd.
 *
 * Documents: everything under docs/ at the top of a project directory, and *.md at any depth. Reading them is not a
 * code read. Changing them is a change like any other.
 *
 * When a command does several things, the first of these that applies is the answer: a change in the project, a code
 * read, unknown, outside_project, document, nothing_to_check.
 *
 * Reply. Code blocks, inline code, URLs, paths, quoted lines, table rows and names with a hyphen, underscore, digit,
 * slash or dot are dropped first. Then Han characters and Latin words are counted, share = han / (han + words).
 * - "zh": not judged below 10 words, wrong when share < 0.3.
 * - "en": not judged below 15 Han characters, wrong when share >= 0.5.
 *
 * Messages are for the coordinator: English, and the one of code_reads contains the limit.
 *
 * check:dup compares this file with the sources: write the types below as interfaces, or derive them from a schema,
 * instead of copying the text.
 */

type EventSource = Readonly<{
  program: "claude" | "agy";
  /** Opaque here, the caller counts by it. Null when the program has no number for the turn. */
  turnId: string | null;
  fromSubagent: boolean;
  /** Absolute. */
  cwd: string;
}>;
type ToolCall = EventSource & Readonly<{
  kind: "tool_call";
  /** The program's own name of the tool, so that the caller can record one that is not in the translation table. */
  toolName: string;
  /** "other": the tool is not in the translation table. */
  action: "change" | "read" | "command" | "other";
  /** Of change and read, as the program gave them: absolute or relative to cwd. Empty when the tool named none. */
  paths: readonly string[];
  /** Null unless action is "command". */
  command: string | null;
}>;
type TurnStarted = EventSource & Readonly<{ kind: "turn_started" }>;
type TurnEnded = EventSource & Readonly<{
  kind: "turn_ended";
  /** Only a turn the program finished by itself is judged. */
  ending: "finished" | "interrupted" | "failed";
  /** Null when it could not be read. */
  lastReply: string | null;
}>;
export type GuardEvent = ToolCall | TurnStarted | TurnEnded;

export type GuardSituation = Readonly<{
  /** "unreadable": the registry could not be read, or the credential is not recognized. */
  standing: ReturnType<typeof coordinatorStanding> | "unreadable";
  /** The project and all its worktrees: absolute, links resolved, no slash at the end. */
  projectDirs: readonly string[];
  /** Code reads already let through in this turn. */
  codeReadsThisTurn: number;
  codeReadsPerTurn: number;
  replyLanguage: "off" | "zh" | "en";
  /** The guard has already asked for a rewrite in this turn. */
  rewriteAsked: boolean;
  /**
   * Follows symbolic links. Takes an absolute path without "." and "..", which need not exist, and gives back an
   * absolute path; one without links comes back as it was.
   */
  resolveLinks: (path: string) => string;
}>;

type AllowReason =
  /** Guards off. */
  | "not_coordinator" | "standing_unreadable"
  /** Tools and commands. "unknown" is "cannot tell", never "looked at it and it is fine". */
  | "code_read" | "document" | "outside_project" | "nothing_to_check" | "unknown" | "unknown_tool"
  /** Replies. "language_not_judged": switched off, too short, unreadable, or not finished by itself. */
  | "language_ok" | "language_not_judged" | "still_wrong_language";

export type GuardDecision = Readonly<{
  outcome: "allow" | "block" | "rewrite";
  /** The guard that blocked or asked; also set for "still_wrong_language". Otherwise null. */
  guard: "file_changes" | "code_reads" | "reply_language" | null;
  reason: AllowReason | "project_file_change" | "too_many_code_reads" | "wrong_language";
  /** The caller adds one to codeReadsThisTurn. A blocked read did not happen; a subagent's is let through uncounted. */
  countsAsCodeRead: boolean;
  /** Set exactly when the outcome is not allow. */
  message: string | null;
}>;

type DecideCoordinatorGuard = (event: GuardEvent, situation: GuardSituation) => GuardDecision;
interface GuardModule { readonly decideCoordinatorGuard: DecideCoordinatorGuard }

function isGuardModule(loaded: unknown): loaded is GuardModule {
  return typeof loaded === "object" && loaded !== null
    && typeof Reflect.get(loaded, "decideCoordinatorGuard") === "function";
}

export async function decide(event: GuardEvent, situation: Partial<GuardSituation> = {}): Promise<GuardDecision> {
  const loaded: unknown = await import("./guard-decision.ts");
  if (!isGuardModule(loaded)) throw new Error("expected decideCoordinatorGuard to be exported");
  return loaded.decideCoordinatorGuard(event, { ...SITUATION, ...situation });
}

export const PROJECT = "/work/app";
export const WORKTREE = "/work/app-worktrees/fix-login";
export const SPACED_WORKTREE = "/work/my app";
export const OUTSIDE = "/work/tmp";
export const LINK_TO_PROJECT = "/work/tmp/current";
export const LINK_TO_WORKTREE_SOURCE = "/work/tmp/login-src";
const LINKS: readonly (readonly [link: string, target: string])[] = [
  [LINK_TO_PROJECT, PROJECT],
  [LINK_TO_WORKTREE_SOURCE, `${WORKTREE}/src`],
];

function resolveFakeLinks(path: string): string {
  const found = LINKS.find(([link]) => path === link || path.startsWith(`${link}/`));
  return found === undefined ? path : found[1] + path.slice(found[0].length);
}

/** The current coordinator at the start of a turn, language guard off. */
const SITUATION: GuardSituation = {
  standing: "current",
  projectDirs: [PROJECT, WORKTREE, SPACED_WORKTREE],
  codeReadsThisTurn: 0,
  codeReadsPerTurn: 2,
  replyLanguage: "off",
  rewriteAsked: false,
  resolveLinks: resolveFakeLinks,
};

const SOURCE: EventSource = { program: "claude", turnId: "turn-1", fromSubagent: false, cwd: PROJECT };

export function command(text: string, source: Partial<EventSource> = {}): GuardEvent {
  return { ...SOURCE, ...source, kind: "tool_call", toolName: "Bash", action: "command", paths: [], command: text };
}
export function changeFiles(paths: readonly string[], source: Partial<EventSource> = {}): GuardEvent {
  return { ...SOURCE, ...source, kind: "tool_call", toolName: "Edit", action: "change", paths, command: null };
}
export function readFiles(paths: readonly string[], source: Partial<EventSource> = {}): GuardEvent {
  return { ...SOURCE, ...source, kind: "tool_call", toolName: "Read", action: "read", paths, command: null };
}
export function otherTool(toolName: string): GuardEvent {
  return { ...SOURCE, kind: "tool_call", toolName, action: "other", paths: [], command: null };
}
export function turnStarted(): GuardEvent {
  return { ...SOURCE, program: "agy", turnId: null, kind: "turn_started" };
}
export function reply(
  lastReply: string | null, ended: Partial<Pick<TurnEnded, "program" | "ending">> = {},
): GuardEvent {
  return { ...SOURCE, kind: "turn_ended", ending: "finished", lastReply, ...ended };
}

/** One line for a test name, whatever the command looks like. */
export function oneLine(text: string): string {
  return text.replaceAll("\n", " \\n ");
}

export function allowed(reason: AllowReason): GuardDecision {
  return {
    outcome: "allow", guard: reason === "still_wrong_language" ? "reply_language" : null, reason,
    countsAsCodeRead: reason === "code_read", message: null,
  };
}
/** Compare with toEqual after taking the message out, see `withoutMessage`. */
export const CHANGE_BLOCKED = {
  outcome: "block", guard: "file_changes", reason: "project_file_change", countsAsCodeRead: false,
} as const;
export const READ_BLOCKED = {
  outcome: "block", guard: "code_reads", reason: "too_many_code_reads", countsAsCodeRead: false,
} as const;
export const REWRITE_ASKED = {
  outcome: "rewrite", guard: "reply_language", reason: "wrong_language", countsAsCodeRead: false,
} as const;
/** The whole decision, with "english" in place of a message that is one. */
export async function decideAndName(event: GuardEvent, situation: Partial<GuardSituation>): Promise<GuardDecision> {
  const decision = await decide(event, situation);
  return decision.message !== null && ENGLISH_SENTENCE.test(decision.message) ? { ...decision, message: "english" } : decision;
}
export function withoutMessage(decision: GuardDecision): Omit<GuardDecision, "message"> {
  const { outcome, guard, reason, countsAsCodeRead } = decision;
  return { outcome, guard, reason, countsAsCodeRead };
}

/** At least four English words in a row and not one Han character. */
export const ENGLISH_SENTENCE = /^(?!.*\p{Script=Han}).*[a-z]+ [a-z]+ [a-z]+ [a-z]+/isu;
