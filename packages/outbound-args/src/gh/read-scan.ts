import {
  extractShortClusterTail,
  matchBooleanLongFlag,
  matchValueFlag,
  partitionPositionalUrlRepos,
  scanArgsWithDoubleDash,
} from "./flags.ts";
import { GENERATED_GH_NO_TEXT_WRITE_RULES } from "./generated-no-text-write-rules.ts";
import {
  GENERATED_GH_READ_RULES,
  type CompactGhReadRuleTuple,
} from "./generated-read-rules.ts";

export interface DecodedGhReadRule {
  readonly boolLong: ReadonlySet<string>;
  readonly valLong: ReadonlySet<string>;
  readonly boolShort: ReadonlySet<string>;
  readonly valShort: ReadonlySet<string>;
  readonly repoPosMode: 0 | 1 | 2;
}

const DECODED_READ_CACHE = new Map<string, DecodedGhReadRule>();
const DECODED_NO_TEXT_WRITE_CACHE = new Map<string, DecodedGhReadRule>();

function toAsciiCharSet(raw: string): ReadonlySet<string> {
  const out = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== undefined) out.add(ch);
  }
  return out;
}

function decodeTuple(tuple: CompactGhReadRuleTuple): DecodedGhReadRule {
  return {
    boolLong: tuple[0].length === 0 ? new Set() : new Set(tuple[0].split(" ")),
    valLong: tuple[1].length === 0 ? new Set() : new Set(tuple[1].split(" ")),
    boolShort: toAsciiCharSet(tuple[2]),
    valShort: toAsciiCharSet(tuple[3]),
    repoPosMode: tuple[4],
  };
}

function lookupDecodedRule(
  key: string,
  table: Readonly<Record<string, CompactGhReadRuleTuple>>,
  cache: Map<string, DecodedGhReadRule>,
): DecodedGhReadRule | null {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const tuple = table[key];
  if (tuple === undefined) return null;
  const decoded = decodeTuple(tuple);
  cache.set(key, decoded);
  return decoded;
}

export function getGhReadSubcommandRule(key: string): DecodedGhReadRule | null {
  return lookupDecodedRule(key, GENERATED_GH_READ_RULES, DECODED_READ_CACHE);
}

function getGhNoTextWriteSubcommandRule(key: string): DecodedGhReadRule | null {
  return lookupDecodedRule(key, GENERATED_GH_NO_TEXT_WRITE_RULES, DECODED_NO_TEXT_WRITE_CACHE);
}

export type GhReadRestScanResult =
  | {
      readonly ok: true;
      readonly rawRepos: readonly string[];
      readonly auxiliaryRepos: readonly string[];
      readonly hostnames: readonly string[];
      readonly sawHelp?: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "unrecognized_flag" | "repo_mismatch";
      readonly detail: string;
    };

interface ReadScanState {
  readonly rawRepos: string[];
  readonly hostnames: string[];
  readonly positionals: string[];
  sawHelp: boolean;
  unrecognizedFlag: string | undefined;
}

function stepReadLongFlag(
  args: readonly string[],
  index: number,
  arg: string,
  rule: DecodedGhReadRule,
  state: ReadScanState,
): number {
  const eqIdx = arg.indexOf("=");
  const name = eqIdx > 2 ? arg.slice(0, eqIdx) : arg;
  if (rule.valLong.has(name)) {
    const matched = matchValueFlag(args, index, [name], []);
    if (matched !== null) {
      if (name === "--repo") state.rawRepos.push(matched.value);
      if (name === "--hostname" || name === "--host") state.hostnames.push(matched.value);
      return matched.nextIndex;
    }
  }
  if (arg === "--help" && rule.boolLong.has("--help")) {
    state.sawHelp = true;
    return index + 1;
  }
  if (matchBooleanLongFlag(arg, rule.boolLong)) return index + 1;
  state.unrecognizedFlag ??= arg;
  return index + 1;
}

function recordShortValueFlag(
  ch: string,
  value: string,
  rule: DecodedGhReadRule,
  state: ReadScanState,
): void {
  if (ch === "R") state.rawRepos.push(value);
  if (ch === "h" && (rule.valLong.has("--hostname") || rule.valLong.has("--host"))) {
    state.hostnames.push(value);
  }
}

function stepReadShortCluster(
  args: readonly string[],
  index: number,
  arg: string,
  rule: DecodedGhReadRule,
  state: ReadScanState,
): number {
  for (let pos = 1; pos < arg.length; pos += 1) {
    const ch = arg[pos];
    if (ch === undefined) break;
    if (rule.valShort.has(ch)) {
      const tail = extractShortClusterTail(args, index, arg, pos);
      recordShortValueFlag(ch, tail.value, rule, state);
      return tail.nextIdx;
    }
    if (!rule.boolShort.has(ch)) {
      state.unrecognizedFlag ??= `-${ch}`;
      return index + 1;
    }
    if (ch === "h") state.sawHelp = true;
  }
  return index + 1;
}

function checkRepoSlugPositionals(
  key: string,
  positionals: readonly string[],
  rawRepos: string[],
): { readonly ok: true } | { readonly ok: false; readonly code: "repo_mismatch"; readonly detail: string } {
  if (key === "repo:view") {
    rawRepos.push(...positionals);
    return positionals.length > 1
      ? { ok: false, code: "repo_mismatch", detail: positionals.join(" ") }
      : { ok: true };
  }
  if (positionals[0] !== undefined) rawRepos.push(positionals[0]);
  return positionals.length > 2
    ? { ok: false, code: "repo_mismatch", detail: positionals.join(" ") }
    : { ok: true };
}

function collectPositionalRepos(
  key: string,
  rule: DecodedGhReadRule,
  positionals: readonly string[],
  rawRepos: string[],
  auxiliaryRepos: string[],
): { readonly ok: true } | { readonly ok: false; readonly code: "repo_mismatch"; readonly detail: string } {
  if (rule.repoPosMode === 1) {
    const slugCheck = checkRepoSlugPositionals(key, positionals, rawRepos);
    if (!slugCheck.ok) return slugCheck;
    const trailing = partitionPositionalUrlRepos(positionals.slice(1), "none");
    auxiliaryRepos.push(...trailing.auxiliaryRepos);
    return { ok: true };
  }
  const urlMode = rule.repoPosMode === 2 ? "single" : "none";
  const partitioned = partitionPositionalUrlRepos(positionals, urlMode);
  rawRepos.push(...partitioned.overrideRepos);
  auxiliaryRepos.push(...partitioned.auxiliaryRepos);
  return { ok: true };
}

function scanGhRuleRest(
  key: string,
  rule: DecodedGhReadRule | null,
  rest: readonly string[],
): GhReadRestScanResult {
  if (rule === null) {
    return { ok: false, code: "unrecognized_flag", detail: key };
  }
  const state: ReadScanState = {
    rawRepos: [],
    hostnames: [],
    positionals: [],
    sawHelp: false,
    unrecognizedFlag: undefined,
  };
  scanArgsWithDoubleDash(
    rest,
    (arg) => { state.positionals.push(arg); },
    (i, arg) => {
      if (arg.startsWith("--")) return stepReadLongFlag(rest, i, arg, rule, state);
      if (arg.startsWith("-") && arg.length >= 2) return stepReadShortCluster(rest, i, arg, rule, state);
      state.positionals.push(arg);
      return i + 1;
    },
  );
  if (state.unrecognizedFlag !== undefined) {
    return { ok: false, code: "unrecognized_flag", detail: state.unrecognizedFlag };
  }
  const auxiliaryRepos: string[] = [];
  const posCheck = collectPositionalRepos(key, rule, state.positionals, state.rawRepos, auxiliaryRepos);
  if (!posCheck.ok) return posCheck;
  return {
    ok: true,
    rawRepos: state.rawRepos,
    auxiliaryRepos,
    hostnames: state.hostnames,
    ...(state.sawHelp ? { sawHelp: true } : {}),
  };
}

/**
 * Strictly scans arguments of a safe read-only `gh` subcommand against the
 * mechanically generated flag table (`GENERATED_GH_READ_RULES`), failing closed
 * on any unrecognized flag and extracting all repo/URL/hostname targets.
 */
export function scanGhReadSubcommandRest(
  key: string,
  rest: readonly string[],
): GhReadRestScanResult {
  return scanGhRuleRest(key, getGhReadSubcommandRule(key), rest);
}

/**
 * Strictly scans arguments of a no-text-write `gh` subcommand against the
 * mechanically generated flag table (`GENERATED_GH_NO_TEXT_WRITE_RULES`),
 * failing closed on any unrecognized flag and extracting all repo/URL/hostname
 * targets.
 */
export function scanGhNoTextWriteSubcommandRest(
  key: string,
  rest: readonly string[],
): GhReadRestScanResult {
  return scanGhRuleRest(key, getGhNoTextWriteSubcommandRule(key), rest);
}
