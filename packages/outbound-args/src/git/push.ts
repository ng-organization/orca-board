import {
  createInitialPushState,
  stepLongPushFlag,
  stepShortPushCluster,
  type PushParseState,
  type PushStepResult,
} from "./push-flags.ts";
import { parseGitPushRefspec, type ParsedGitRefspec } from "./refspec.ts";

export type GitDenyCode =
  | "disallowed_subcommand"
  | "disallowed_subcommand_flag"
  | "disallowed_merge_strategy"
  | "unrecognized_subcommand_flag"
  | "unrecognized_subcommand"
  | "unrecognized_global_flag"
  | "disallowed_global_flag"
  | "disallowed_env_var"
  | "missing_global_flag_value"
  | "shell_alias_denied"
  | "invalid_alias"
  | "alias_depth_exceeded"
  | "alias_lookup_failed"
  | "disallowed_push_flag"
  | "unrecognized_push_flag"
  | "force_refspec_denied"
  | "invalid_refspec";

export interface GitPushFlagsSummary {
  readonly force: boolean;
  readonly forceWithLease: boolean;
  readonly forceIfIncludes: boolean;
  readonly delete: boolean;
  readonly tags: boolean;
  readonly all: boolean;
  readonly mirror: boolean;
  readonly prune: boolean;
  readonly signed: boolean;
  readonly dryRun: boolean;
  readonly setUpstream: boolean;
  readonly pushOptions: readonly string[];
}

export interface ParsedGitPushPlan {
  readonly globalArgs: readonly string[];
  readonly sanitizedPushArgs: readonly string[];
  readonly skipRepoHook: boolean;
  readonly repoPath?: string;
  readonly remote?: string;
  readonly refspecs: readonly ParsedGitRefspec[];
  readonly flags: GitPushFlagsSummary;
}

/** What followed `push` once aliases were expanded; present only when the caller asked for it. */
interface WithPushArgs {
  readonly pushArgs?: readonly string[];
}

export type GitCommandDecision =
  /** `runArgs` is the judged argv with every alias expanded: run exactly this, never the argv the caller typed. */
  | { readonly kind: "passthrough"; readonly subcommand?: string; readonly runArgs: readonly string[] }
  | ({ readonly kind: "push" } & ParsedGitPushPlan & WithPushArgs)
  | ({ readonly kind: "deny"; readonly code: GitDenyCode; readonly detail: string } & WithPushArgs);

export interface ParseGitPushContext {
  readonly repoPath?: string;
}

function parseAllRefspecs(
  rawRefspecs: readonly string[],
):
  | { readonly ok: true; readonly refspecs: readonly ParsedGitRefspec[] }
  | { readonly ok: false; readonly decision: GitCommandDecision } {
  const refspecs: ParsedGitRefspec[] = [];
  for (const raw of rawRefspecs) {
    const parsed = parseGitPushRefspec(raw);
    if (!parsed.ok) {
      return { ok: false, decision: { kind: "deny", code: "invalid_refspec", detail: raw } };
    }
    if (parsed.refspec.force) {
      return { ok: false, decision: { kind: "deny", code: "force_refspec_denied", detail: raw } };
    }
    refspecs.push(parsed.refspec);
  }
  return { ok: true, refspecs };
}

function stepPushToken(
  pushArgs: readonly string[],
  index: number,
  arg: string,
  state: PushParseState,
): PushStepResult {
  if (!state.afterDoubleDash) {
    if (arg === "--") {
      state.afterDoubleDash = true;
      state.sanitizedPushArgs.push(arg);
      return { kind: "next", index: index + 1 };
    }
    if (arg.startsWith("--")) return stepLongPushFlag(pushArgs, index, arg, state);
    if (arg.startsWith("-") && arg.length >= 2) {
      return stepShortPushCluster(pushArgs, index, arg, state);
    }
  }
  state.positionals.push(arg);
  state.sanitizedPushArgs.push(arg);
  return { kind: "next", index: index + 1 };
}

function buildPushFlagsSummary(state: PushParseState): GitPushFlagsSummary {
  return {
    force: state.force,
    forceWithLease: state.forceWithLease,
    forceIfIncludes: state.forceIfIncludes,
    delete: state.delete,
    tags: state.tags,
    all: state.all,
    mirror: state.mirror,
    prune: state.prune,
    signed: state.signed,
    dryRun: state.dryRun,
    setUpstream: state.setUpstream,
    pushOptions: state.pushOptions,
  };
}

export function parseGitPushInvocation(
  globalArgs: readonly string[],
  pushArgs: readonly string[],
  context?: ParseGitPushContext,
): GitCommandDecision {
  const state = createInitialPushState();
  for (let i = 0; i < pushArgs.length; ) {
    const arg = pushArgs[i];
    if (arg === undefined) break;
    const step = stepPushToken(pushArgs, i, arg, state);
    if (step.kind === "help") {
      return { kind: "passthrough", subcommand: "push", runArgs: [...globalArgs, "push", ...pushArgs] };
    }
    if (step.kind === "deny") return { kind: "deny", code: step.code, detail: step.detail };
    i = step.index;
  }

  // Real git push: positional <repository> takes precedence over --repo=<repository>.
  const firstPos = state.positionals[0];
  if (state.repoFlagValue !== undefined && firstPos !== undefined && firstPos.startsWith("+")) {
    return { kind: "deny", code: "force_refspec_denied", detail: firstPos };
  }
  const remote = firstPos ?? state.repoFlagValue;
  const parsedRefs = parseAllRefspecs(state.positionals.slice(1));
  if (!parsedRefs.ok) return parsedRefs.decision;

  return {
    kind: "push",
    globalArgs,
    sanitizedPushArgs: state.sanitizedPushArgs,
    skipRepoHook: state.skipRepoHook,
    ...(context?.repoPath !== undefined ? { repoPath: context.repoPath } : {}),
    ...(remote !== undefined ? { remote } : {}),
    refspecs: parsedRefs.refspecs,
    flags: buildPushFlagsSummary(state),
  };
}
