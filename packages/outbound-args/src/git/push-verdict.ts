import {
  GIT_PUSH_BOOLEAN_LONG_FLAGS,
  GIT_PUSH_DISALLOWED_LONG_FLAGS,
  GIT_PUSH_VALUE_FLAGS,
} from "./constants.ts";
import { parseGitPushInvocation, type ParsedGitPushPlan } from "./push.ts";
import { isGitRemoteUrlLike, normalizeBranchDestination, type ParsedGitRefspec } from "./refspec.ts";

export type GitPushRefusalCode =
  | "force_push"
  | "whole_repository"
  | "remote_not_named"
  | "branch_not_named"
  | "branch_unclear"
  | "protected_branch"
  | "mixed_delete"
  | "own_branch_unknown"
  | "not_own_branch"
  | "lease_with_tags"
  | "checks_skipped";

export type GitPushVerdict =
  /** An ordinary push: rewrites and deletes nothing on the remote. */
  | { readonly kind: "plain" }
  /** `--force-with-lease`, only to the caller's own, explicitly named branch. */
  | { readonly kind: "own_branch_lease" }
  /** Only deletes remote branches, none of them protected. */
  | { readonly kind: "delete_remote" }
  /** Ordinary, but only git's own settings say where it goes: `git push`, `git push origin HEAD`. */
  | { readonly kind: "destination_unclear" }
  | { readonly kind: "refused"; readonly code: GitPushRefusalCode };

export interface ClassifyGitPushOptions {
  /** The branch that belongs to the caller; `null` when nobody knows. */
  readonly ownBranch: string | null;
  /** Branches nobody may push to directly, such as `main`. */
  readonly protectedBranches: readonly string[];
}

function refused(code: GitPushRefusalCode): GitPushVerdict {
  return { kind: "refused", code };
}

/** git also accepts `heads/main` for `refs/heads/main`. */
function branchName(destination: string): string | null {
  const name = normalizeBranchDestination(destination);
  return name !== null && !destination.startsWith("refs/") && name.startsWith("heads/")
    ? name.slice("heads/".length)
    : name;
}

/** `HEAD`, `@`, `@{u}` and the like depend on the state of the repository. */
function isClearName(name: string): boolean {
  return !/^(?:HEAD|@)$/iu.test(name) && !/[\s~^:?*[\\]|@\{|\.\.|^[-/]|\/$|\/\//u.test(name);
}

function isTag(destination: string): boolean {
  return /^(?:refs\/)?tags\/./u.test(destination);
}

/** A lone `HEAD` or `@` means "whatever is checked out"; `<src>:HEAD` names the remote's own HEAD instead. */
function isCheckedOutBranch(refspec: ParsedGitRefspec): boolean {
  return !refspec.hasExplicitColon && /^(?:HEAD|@)$/iu.test(refspec.destination ?? "");
}

function checkDestination(refspec: ParsedGitRefspec, protectedBranches: readonly string[]): GitPushRefusalCode | null {
  const { destination } = refspec;
  if (refspec.force) return "force_push";
  if (refspec.hasWildcard || refspec.isMatching || refspec.negative) return "whole_repository";
  if (destination === null) return "branch_not_named";
  if (isCheckedOutBranch(refspec)) return null;
  if (!isClearName(destination)) return "branch_unclear";
  if (isTag(destination)) return refspec.isDeletion ? "branch_unclear" : null;
  const name = branchName(destination);
  if (name === null) return "branch_unclear";
  return protectedBranches.includes(name) ? "protected_branch" : null;
}

/** Why the arguments alone do not tell where the push goes; `null` when they do. */
function missingDestination(plan: ParsedGitPushPlan): GitPushRefusalCode | null {
  if (plan.remote === undefined || plan.remote === "") return "remote_not_named";
  if (plan.refspecs.length === 0) return "branch_not_named";
  return plan.refspecs.some(isCheckedOutBranch) ? "branch_unclear" : null;
}

function findRefusal(plan: ParsedGitPushPlan, protectedBranches: readonly string[]): GitPushRefusalCode | null {
  const { flags } = plan;
  if (flags.force) return "force_push";
  if (plan.skipRepoHook) return "checks_skipped";
  if (flags.all || flags.mirror || flags.prune) return "whole_repository";
  // `git push +branch` and `git push :branch`: a refspec stands where the remote belongs.
  if (/^[+:]/u.test(plan.remote ?? "")) return "remote_not_named";
  for (const refspec of plan.refspecs) {
    const code = checkDestination(refspec, protectedBranches);
    if (code !== null) return code;
  }
  return null;
}

/** The branch named in `--force-with-lease=<branch>[:<commit>]`, for every such option. */
function leaseBranches(plan: ParsedGitPushPlan): readonly string[] {
  return plan.sanitizedPushArgs.flatMap((arg) => {
    const value = /^--force-with-lease=([^:]*)/u.exec(arg)?.[1];
    return value === undefined ? [] : [value];
  });
}

function classifyLease(plan: ParsedGitPushPlan, ownBranch: string | null): GitPushVerdict {
  if (ownBranch === null) return refused("own_branch_unknown");
  if (plan.flags.tags) return refused("lease_with_tags");
  const names = [
    ...plan.refspecs.map((refspec) => refspec.destination ?? ""),
    ...leaseBranches(plan),
  ];
  return names.every((name) => !isTag(name) && branchName(name) === ownBranch)
    ? { kind: "own_branch_lease" }
    : refused("not_own_branch");
}

/**
 * The only place that decides what kind of push a parsed `git push` is. It is pure: it
 * starts no process and reads no file. Pushes the parser itself denies never get here;
 * callers treat those as refused. With several branches the strictest one counts.
 */
export function classifyGitPush(plan: ParsedGitPushPlan, options: ClassifyGitPushOptions): GitPushVerdict {
  const { flags, refspecs } = plan;
  const refusal = findRefusal(plan, options.protectedBranches);
  if (refusal !== null) return refused(refusal);
  const deletes = flags.delete || refspecs.some((refspec) => refspec.isDeletion);
  const missing = missingDestination(plan);
  if (missing !== null) {
    return deletes || flags.forceWithLease ? refused(missing) : { kind: "destination_unclear" };
  }
  if (deletes) {
    const onlyDeletes = flags.delete
      ? refspecs.every((refspec) => !refspec.hasExplicitColon)
      : refspecs.every((refspec) => refspec.isDeletion);
    return onlyDeletes && !flags.forceWithLease ? { kind: "delete_remote" } : refused("mixed_delete");
  }
  return flags.forceWithLease ? classifyLease(plan, options.ownBranch) : { kind: "plain" };
}

export type GitPushJudgement =
  | { readonly decision: "allow"; readonly code: "own_branch" | "own_branch_lease" }
  /** `named_destination`: the arguments say where it goes. `unclear_destination`: only git's settings do. */
  | { readonly decision: "ask"; readonly code: "named_destination" | "unclear_destination" }
  | { readonly decision: "deny"; readonly code: GitPushRefusalCode | "delete_remote" | "unrecognized" };

const LONG_FLAGS: readonly string[] = [
  ...GIT_PUSH_BOOLEAN_LONG_FLAGS,
  ...GIT_PUSH_VALUE_FLAGS,
  ...GIT_PUSH_DISALLOWED_LONG_FLAGS,
  "--help",
];

/** git accepts any unambiguous beginning of a long option; `null` when it is ambiguous or unknown. */
function fullLongFlag(arg: string): string | null {
  const name = /^[^=]*/u.exec(arg)?.[0] ?? "";
  if (LONG_FLAGS.includes(name)) return arg;
  const [match, ...others] = LONG_FLAGS.filter((flag) => flag.startsWith(name));
  return match === undefined || others.length > 0 ? null : `${match}${arg.slice(name.length)}`;
}

/** Writes abbreviated long options in full; `null` when one of them cannot be told. */
function expandLongFlags(pushArgs: readonly string[]): readonly string[] | null {
  const expanded: string[] = [];
  let isValue = false;
  for (const [index, arg] of pushArgs.entries()) {
    if (isValue || !arg.startsWith("-")) {
      expanded.push(arg);
      isValue = false;
      continue;
    }
    if (arg === "--") return [...expanded, ...pushArgs.slice(index)];
    const full = arg.startsWith("--") ? fullLongFlag(arg) : arg;
    if (full === null) return null;
    expanded.push(full);
    // `-o` takes the next argument, also at the end of a cluster such as `-uo`.
    isValue = GIT_PUSH_VALUE_FLAGS.has(full) || /^-[^-o]*o$/u.test(full);
  }
  return expanded;
}

/** `on-demand` and `only` also push submodules, to wherever their own settings point. */
function pushesSubmodules({ sanitizedPushArgs }: ParsedGitPushPlan): boolean {
  return sanitizedPushArgs.some((arg, index) => {
    const value = arg === "--recurse-submodules" ? sanitizedPushArgs[index + 1] : /^--recurse-submodules=(.*)$/su.exec(arg)?.[1];
    return value !== undefined && value !== "check" && value !== "no";
  });
}

/** Nothing but the caller's own branch, to a remote that is named rather than spelled out as an address. */
function sendsOnlyOwnBranch(plan: ParsedGitPushPlan, ownBranch: string | null): boolean {
  return (
    ownBranch !== null &&
    !isGitRemoteUrlLike(plan.remote ?? "") &&
    !plan.flags.tags &&
    !plan.sanitizedPushArgs.includes("--follow-tags") &&
    plan.refspecs.every(({ destination }) => destination !== null && !isTag(destination) && branchName(destination) === ownBranch)
  );
}

/**
 * Judges one `git push` from nothing but the arguments after `push`: allow, ask or deny,
 * with a fixed reason code that never repeats the command. Callers strip git's global
 * options (`-C`, `-c`) first and answer for them, and for what a remote's name stands for.
 */
export function judgeGitPush(pushArgs: readonly string[], options: ClassifyGitPushOptions): GitPushJudgement {
  const args = expandLongFlags(pushArgs);
  if (args === null) return { decision: "deny", code: "unrecognized" };
  const plan = parseGitPushInvocation([], args);
  if (plan.kind !== "push") {
    const forced = plan.kind === "deny" && plan.code === "force_refspec_denied";
    return { decision: "deny", code: forced ? "force_push" : "unrecognized" };
  }
  const verdict = classifyGitPush(plan, options);
  if (verdict.kind === "refused") return { decision: "deny", code: verdict.code };
  if (verdict.kind === "delete_remote") return { decision: "deny", code: "delete_remote" };
  if (verdict.kind === "destination_unclear" || pushesSubmodules(plan)) {
    return { decision: "ask", code: "unclear_destination" };
  }
  if (!sendsOnlyOwnBranch(plan, options.ownBranch)) return { decision: "ask", code: "named_destination" };
  return { decision: "allow", code: verdict.kind === "own_branch_lease" ? "own_branch_lease" : "own_branch" };
}
