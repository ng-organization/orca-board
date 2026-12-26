import {
  GIT_BUILTIN_MERGE_STRATEGIES,
  GIT_DISALLOWED_BISECT_ACTIONS,
  GIT_SAFE_SUBMODULE_ACTIONS,
  GIT_SHORT_STRATEGY_SUBCOMMANDS,
  GIT_STRATEGY_SUBCOMMANDS,
} from "./constants.ts";
import {
  GENERATED_GIT_SUBCOMMAND_OPTIONS,
  type CompactGitOptionTuple,
} from "./generated-options.ts";

export interface GitSubcommandOptionSpec {
  readonly boolLong: ReadonlySet<string>;
  readonly valLong: ReadonlySet<string>;
  readonly boolShort: ReadonlySet<string>;
  readonly valShort: ReadonlySet<string>;
  readonly deniedLong: readonly string[];
  readonly deniedShort: ReadonlySet<string>;
}

const NUMERIC_SHORT_FLAG_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "format-patch",
  "grep",
  "log",
  "reflog",
  "rev-list",
  "shortlog",
  "show",
  "whatchanged",
]);

const PARSED_SPEC_CACHE = new Map<string, GitSubcommandOptionSpec>();

function splitWords(raw: string): ReadonlySet<string> {
  if (raw.length === 0) return new Set();
  return new Set(raw.split(" "));
}

function splitChars(raw: string): ReadonlySet<string> {
  const out = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== undefined) out.add(ch);
  }
  return out;
}

function decodeSpec(tuple: CompactGitOptionTuple): GitSubcommandOptionSpec {
  return {
    boolLong: splitWords(tuple[0]),
    valLong: splitWords(tuple[1]),
    boolShort: splitChars(tuple[2]),
    valShort: splitChars(tuple[3]),
    deniedLong: tuple[4].length === 0 ? [] : tuple[4].split(" "),
    deniedShort: splitChars(tuple[5]),
  };
}

export function getGitSubcommandOptionSpec(subcommand: string): GitSubcommandOptionSpec | null {
  const cached = PARSED_SPEC_CACHE.get(subcommand);
  if (cached !== undefined) return cached;
  const tuple = GENERATED_GIT_SUBCOMMAND_OPTIONS[subcommand];
  if (tuple === undefined) return null;
  const spec = decodeSpec(tuple);
  PARSED_SPEC_CACHE.set(subcommand, spec);
  return spec;
}

export type SubcommandArgsCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | "disallowed_subcommand"
        | "disallowed_subcommand_flag"
        | "disallowed_merge_strategy"
        | "unrecognized_subcommand_flag";
      readonly detail: string;
    };

function matchesDeniedLongPrefix(name: string, deniedLong: readonly string[]): boolean {
  if (name.length < 4) return false;
  return deniedLong.some((flag) => flag === name || flag.startsWith(name));
}

/** `--strategy` 和它认得出的缩写。 */
function isStrategyLongFlag(subcommand: string, name: string): boolean {
  return GIT_STRATEGY_SUBCOMMANDS.has(subcommand) && name.length >= 5 && "--strategy".startsWith(name);
}

function checkMergeStrategyValue(
  strategy: string | undefined,
): Extract<SubcommandArgsCheckResult, { readonly ok: false }> | null {
  if (strategy !== undefined && GIT_BUILTIN_MERGE_STRATEGIES.has(strategy)) return null;
  return { ok: false, code: "disallowed_merge_strategy", detail: strategy ?? "(missing)" };
}

function stepSubcommandLongFlag(
  subcommand: string,
  arg: string,
  next: string | undefined,
  index: number,
  spec: GitSubcommandOptionSpec,
): { readonly ok: true; readonly nextIndex: number } | Extract<SubcommandArgsCheckResult, { readonly ok: false }> {
  const eqIdx = arg.indexOf("=");
  const hasEq = eqIdx > 2;
  const name = hasEq ? arg.slice(0, eqIdx) : arg;

  if (matchesDeniedLongPrefix(name, spec.deniedLong)) {
    return { ok: false, code: "disallowed_subcommand_flag", detail: arg };
  }
  if (isStrategyLongFlag(subcommand, name)) {
    const denied = checkMergeStrategyValue(hasEq ? arg.slice(eqIdx + 1) : next);
    if (denied !== null) return denied;
  }
  if (hasEq) {
    if (spec.valLong.has(name) || spec.boolLong.has(name)) {
      return { ok: true, nextIndex: index + 1 };
    }
    return { ok: false, code: "unrecognized_subcommand_flag", detail: arg };
  }
  if (spec.boolLong.has(name)) return { ok: true, nextIndex: index + 1 };
  if (spec.valLong.has(name)) return { ok: true, nextIndex: index + 2 };
  return { ok: false, code: "unrecognized_subcommand_flag", detail: arg };
}

type ShortCharStep =
  | { readonly kind: "continue" }
  | { readonly kind: "done"; readonly nextIndex: number }
  | Extract<SubcommandArgsCheckResult, { readonly ok: false }>;

function stepSubcommandShortChar(
  subcommand: string,
  ch: string,
  arg: string,
  next: string | undefined,
  pos: number,
  index: number,
  spec: GitSubcommandOptionSpec,
): ShortCharStep {
  if (spec.deniedShort.has(ch)) {
    return { ok: false, code: "disallowed_subcommand_flag", detail: arg };
  }
  if (spec.valShort.has(ch)) {
    if (ch === "s" && GIT_SHORT_STRATEGY_SUBCOMMANDS.has(subcommand)) {
      const denied = checkMergeStrategyValue(pos === arg.length - 1 ? next : arg.slice(pos + 1));
      if (denied !== null) return denied;
    }
    const consumesNext = pos === arg.length - 1 && !spec.boolShort.has(ch);
    return { kind: "done", nextIndex: consumesNext ? index + 2 : index + 1 };
  }
  if (spec.boolShort.has(ch)) return { kind: "continue" };
  return { ok: false, code: "unrecognized_subcommand_flag", detail: `-${ch}` };
}

function stepSubcommandShortCluster(
  subcommand: string,
  arg: string,
  next: string | undefined,
  index: number,
  spec: GitSubcommandOptionSpec,
): { readonly ok: true; readonly nextIndex: number } | Extract<SubcommandArgsCheckResult, { readonly ok: false }> {
  if (NUMERIC_SHORT_FLAG_SUBCOMMANDS.has(subcommand) && /^-\d+$/u.test(arg)) {
    return { ok: true, nextIndex: index + 1 };
  }
  for (let pos = 1; pos < arg.length; pos += 1) {
    const ch = arg[pos];
    if (ch === undefined) break;
    const step = stepSubcommandShortChar(subcommand, ch, arg, next, pos, index, spec);
    if ("ok" in step) return step;
    if (step.kind === "done") return { ok: true, nextIndex: step.nextIndex };
  }
  return { ok: true, nextIndex: index + 1 };
}

function stepSubcommandToken(
  subcommand: string,
  arg: string,
  next: string | undefined,
  index: number,
  spec: GitSubcommandOptionSpec,
  positionals: string[],
): { readonly ok: true; readonly nextIndex: number } | Extract<SubcommandArgsCheckResult, { readonly ok: false }> {
  if (arg.startsWith("--")) return stepSubcommandLongFlag(subcommand, arg, next, index, spec);
  if (arg.startsWith("-") && arg.length >= 2) return stepSubcommandShortCluster(subcommand, arg, next, index, spec);
  positionals.push(arg);
  return { ok: true, nextIndex: index + 1 };
}

/** 最后这个选项带值、不带值都行。 */
function endsWithOptionalValueOption(arg: string, spec: GitSubcommandOptionSpec): boolean {
  if (arg.startsWith("--")) return spec.boolLong.has(arg) && spec.valLong.has(arg);
  const last = arg.slice(-1);
  return arg.startsWith("-") && spec.boolShort.has(last) && spec.valShort.has(last);
}

function checkSpecialSubcommandPositionals(
  subcommand: string,
  positionals: readonly string[],
): SubcommandArgsCheckResult {
  if (subcommand === "bisect") {
    const action = positionals[0];
    if (action !== undefined && GIT_DISALLOWED_BISECT_ACTIONS.has(action)) {
      return { ok: false, code: "disallowed_subcommand", detail: `bisect ${action}` };
    }
  }
  if (subcommand === "submodule") {
    const action = positionals[0];
    if (action !== undefined && !GIT_SAFE_SUBMODULE_ACTIONS.has(action)) {
      return { ok: false, code: "disallowed_subcommand", detail: `submodule ${action}` };
    }
  }
  return { ok: true };
}

/**
 * Validates every option of an allowed Git subcommand fail-closed against the
 * mechanically generated table (`GENERATED_GIT_SUBCOMMAND_OPTIONS`).
 */
export function validateGitSubcommandArgs(
  subcommand: string,
  args: readonly string[],
): SubcommandArgsCheckResult {
  const spec = getGitSubcommandOptionSpec(subcommand);
  if (spec === null) {
    return { ok: false, code: "disallowed_subcommand", detail: subcommand };
  }
  const positionals: string[] = [];
  for (let i = 0; i < args.length; ) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    const res = stepSubcommandToken(subcommand, arg, args[i + 1], i, spec, positionals);
    if (!res.ok) return res;
    i = res.nextIndex;
    if (args[i] === "--" && endsWithOptionalValueOption(arg, spec)) i += 1;
  }
  return checkSpecialSubcommandPositionals(subcommand, positionals);
}
