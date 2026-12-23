import { isGhQuery } from "../gh/query/gh-query.ts";
import { GIT_GLOBAL_VALUE_FLAGS } from "../git/constants.ts";
import { isPipeFilter } from "./pipe-filter.ts";
import { MAX_SOURCE_LENGTH, UnsupportedSyntax, joinContinuedLines, splitCommand, type Pipeline } from "./split-command.ts";

export interface RouteCommandInput {
  readonly command: string;
  /** Where the command starts. */
  readonly cwd: string;
  /** The only directories a command may start in or `cd` to; directories inside them do not count. */
  readonly allowedDirs: readonly string[];
  readonly remoteNames: readonly string[];
  /** Gets the whole call from `git` on, without quotes. */
  readonly judgePush: (argv: readonly string[]) => "allow" | "ask" | "deny";
}

export interface CommandRoute {
  /** `outside` runs outside the sandbox without asking, `sandbox` inside it. */
  readonly route: "deny" | "ask" | "outside" | "sandbox";
  readonly reason: string;
  /** Kept in the sandbox although it mentions a program that has to reach the network. */
  readonly needsHint: boolean;
}

type ProgramKind = "denied_push" | "push" | "gh_write" | "keychain" | "reaches_out" | "companion" | "other";

const GIT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...GIT_GLOBAL_VALUE_FLAGS, "-c", "--git-dir", "--work-tree", "--config-env",
]);
/** Reads the login keychain, which the sandbox does not protect; macOS finds it in capitals as well. */
const KEYCHAIN_PROGRAM = /(?:^|\/)security$/iu;
const BRANCH = /^\w[\w./-]*$/u;

const MENTIONS_GH_OR_ORCA = /(?<![\w.-])(?:gh|orca)(?![\w./-])/u;
const MENTIONS_GIT = /(?<![\w.-])git(?![\w./-])/u;
const MENTIONS_REMOTE_ACTION = /(?<![\w./-])(?:fetch|pull|clone|push|ls-remote)(?![\w./-])/u;

/** One `orca` call: anything in single quotes, no `$` or backtick in double quotes, no shell marks outside quotes. */
const SINGLE_ORCA = /^orca(?![^ \t])(?:[^'"\\$`;|&<>()#\n]|\\[^$`;|&<>()\n]|'[^']*'|"(?:[^"\\$`]|\\[^$`])*")*$/u;

/** A `#` outside quotes is refused as well: a quote in a comment would hide the lines behind it. */
export function isSingleOrcaCommand(command: string): boolean {
  return command.length <= MAX_SOURCE_LENGTH && SINGLE_ORCA.test(command);
}

function gitKind(argv: readonly string[], { remoteNames, judgePush }: RouteCommandInput): ProgramKind {
  let index = 1;
  for (let flag = argv[1]; flag?.startsWith("-") === true; flag = argv[index]) index += GIT_VALUE_FLAGS.has(flag) ? 2 : 1;
  if (argv[index] === "push") return judgePush(argv) === "deny" ? "denied_push" : "push";
  const [, subcommand, remote, ...branches] = argv;
  const isListing = subcommand === "ls-remote" && remote !== undefined && remoteNames.includes(remote);
  return isListing && branches.every((branch) => BRANCH.test(branch)) ? "reaches_out" : "other";
}

function programKind(argv: readonly string[], isPiped: boolean, input: RouteCommandInput): ProgramKind {
  const [name = "", ...args] = argv;
  if (KEYCHAIN_PROGRAM.test(name)) return "keychain";
  switch (name) {
    case "orca":
      return "reaches_out";
    case "gh":
      return isGhQuery(args) ? "reaches_out" : "gh_write";
    case "git":
      return gitKind(argv, input);
    case "cd":
      return args.length === 1 && input.allowedDirs.includes(args[0] ?? "") ? "companion" : "other";
    case "echo":
      return /^-\w/u.test(args[0] ?? "") ? "other" : "companion";
    case "true":
      return args.length === 0 ? "companion" : "other";
    default:
      return isPiped && isPipeFilter(argv) ? "companion" : "other";
  }
}

/** Looks at the words as the shell would read them, so that quotes and continued lines hide nothing. */
function mentionsNetwork(command: string): boolean {
  const bare = joinContinuedLines(command).replaceAll(/[\\'"]/gu, "");
  return MENTIONS_GH_OR_ORCA.test(bare)
    || bare.split(/[\n;|&]/u).some((part) => MENTIONS_GIT.test(part) && MENTIONS_REMOTE_ACTION.test(part));
}

function inSandbox(command: string, reason: string): CommandRoute {
  return { route: "sandbox", reason, needsHint: mentionsNetwork(command) };
}

function routePipelines(pipelines: readonly Pipeline[], input: RouteCommandInput): CommandRoute {
  const kinds = new Set(pipelines.flatMap((programs) => programs.map((argv, index) => programKind(argv, index > 0, input))));
  if (kinds.has("denied_push")) return { route: "deny", reason: "This git push is not allowed.", needsHint: false };
  if (kinds.has("push")) return { route: "ask", reason: "git push changes the remote repository.", needsHint: false };
  if (kinds.has("gh_write")) {
    return { route: "ask", reason: "This gh command is not on the list of queries.", needsHint: false };
  }
  if (kinds.has("keychain")) return { route: "ask", reason: "security can read the login keychain.", needsHint: false };
  if (!input.allowedDirs.includes(input.cwd)) return inSandbox(input.command, "The command starts in another directory.");
  if (kinds.has("other")) return inSandbox(input.command, "A part of the command is not on the list.");
  if (!kinds.has("reaches_out")) return inSandbox(input.command, "Nothing in the command has to reach the network.");
  return { route: "outside", reason: "The command only asks orca, GitHub or the remote repository.", needsHint: false };
}

/** Decides what happens to a whole shell command. Whatever cannot be read for certain goes into the sandbox. */
export function routeCommand(input: RouteCommandInput): CommandRoute {
  try {
    return routePipelines(splitCommand(input.command), input);
  } catch (error) {
    if (error instanceof UnsupportedSyntax) return inSandbox(input.command, error.message);
    throw error;
  }
}
