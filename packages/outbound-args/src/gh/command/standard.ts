import {
  extractShortClusterTail,
  matchBooleanLongFlag,
  matchValueFlag,
  partitionPositionalUrlRepos,
  scanArgsWithDoubleDash,
} from "../rules/flags.ts";
import type { FlagSpec, GhFileRefItem, GhInlineTextItem, SubcommandRule } from "../rules/rules.ts";

const FILL_LONG_FLAGS = new Set([
  "--fill",
  "--fill=true",
  "--fill-first",
  "--fill-first=true",
  "--fill-verbose",
  "--fill-verbose=true",
]);

export interface StandardRuleScanOutput {
  readonly inlineTexts: readonly GhInlineTextItem[];
  readonly fileRefs: readonly GhFileRefItem[];
  readonly rawRepos: readonly string[];
  readonly auxiliaryRepos: readonly string[];
  readonly readsStdin: boolean;
  readonly fillsFromGit: boolean;
  readonly baseBranch?: string;
  readonly headBranch?: string;
  readonly isOutbound: boolean;
  readonly sawHelp?: boolean;
  readonly unrecognizedFlag?: string;
}

interface StandardScanState {
  readonly inlineTexts: GhInlineTextItem[];
  readonly fileRefs: GhFileRefItem[];
  readonly positionals: string[];
  readonly rawRepos: string[];
  readonly textShortMap: ReadonlyMap<string, FlagSpec>;
  readonly fileShortSet: ReadonlySet<string>;
  readonly otherShortSet: ReadonlySet<string>;
  readonly boolLongSet: ReadonlySet<string>;
  readonly boolShortSet: ReadonlySet<string>;
  readsStdin: boolean;
  matchedAny: boolean;
  fillsFromGit: boolean;
  baseBranch: string | undefined;
  headBranch: string | undefined;
  sawStandaloneHelp: boolean;
  unrecognizedFlag: string | undefined;
}

function recordFileFlagValue(label: string, val: string, state: StandardScanState): void {
  state.matchedAny = true;
  if (val === "-") state.readsStdin = true;
  else if (val.length > 0) state.fileRefs.push({ kind: "flag", label, pathText: val });
}

function recordAttachValue(rawAttach: string, state: StandardScanState): void {
  const hashIdx = rawAttach.indexOf("#");
  const pathText = hashIdx === -1 ? rawAttach : rawAttach.slice(0, hashIdx);
  const altText = hashIdx === -1 ? "" : rawAttach.slice(hashIdx + 1);
  if (pathText.length > 0) {
    state.fileRefs.push({ kind: "attach_file", label: "--attach", pathText });
    state.matchedAny = true;
  }
  if (altText.length > 0) {
    state.inlineTexts.push({ kind: "attach_alt", label: "--attach alt", text: altText });
    state.matchedAny = true;
  }
}

function stepStandardTextOrFileLongFlag(
  args: readonly string[],
  index: number,
  rule: SubcommandRule,
  state: StandardScanState,
): number | null {
  if (rule.fileFlag !== undefined) {
    const fileMatch = matchValueFlag(args, index, rule.fileFlag.long, []);
    if (fileMatch !== null) {
      recordFileFlagValue(rule.fileFlag.label, fileMatch.value, state);
      return fileMatch.nextIndex;
    }
  }
  for (const tf of rule.textFlags) {
    const matched = matchValueFlag(args, index, tf.long, []);
    if (matched !== null) {
      state.matchedAny = true;
      if (matched.value.length > 0) {
        state.inlineTexts.push({ kind: "flag", label: tf.label, text: matched.value });
      }
      return matched.nextIndex;
    }
  }
  return null;
}

function stepStandardLongFlag(
  args: readonly string[],
  index: number,
  arg: string,
  rule: SubcommandRule,
  state: StandardScanState,
): number {
  const repoMatch = matchValueFlag(args, index, ["--repo"], []);
  if (repoMatch !== null) { state.rawRepos.push(repoMatch.value); return repoMatch.nextIndex; }
  if (rule.supportsAttach === true) {
    const attachMatch = matchValueFlag(args, index, ["--attach"], []);
    if (attachMatch !== null) { recordAttachValue(attachMatch.value, state); return attachMatch.nextIndex; }
  }
  if (rule.supportsRecover === true) {
    const recoverMatch = matchValueFlag(args, index, ["--recover"], []);
    if (recoverMatch !== null) {
      state.matchedAny = true;
      state.fileRefs.push({ kind: "flag", label: "--recover", pathText: recoverMatch.value });
      return recoverMatch.nextIndex;
    }
  }
  const textOrFile = stepStandardTextOrFileLongFlag(args, index, rule, state);
  if (textOrFile !== null) return textOrFile;
  if (rule.otherValueLong !== undefined) {
    const other = matchValueFlag(args, index, rule.otherValueLong, []);
    if (other !== null) return other.nextIndex;
  }
  if (matchBooleanLongFlag(arg, state.boolLongSet)) return index + 1;
  state.unrecognizedFlag ??= arg;
  return index + 1;
}

function applyOtherShortFlag(
  ch: string,
  val: string,
  rule: SubcommandRule,
  state: StandardScanState,
): void {
  if (rule.supportsFill !== true) return;
  if (ch === "B" && val.length > 0) state.baseBranch = val;
  if (ch === "H") state.headBranch = val;
}

function applyShortClusterChar(params: {
  readonly args: readonly string[];
  readonly index: number;
  readonly arg: string;
  readonly pos: number;
  readonly ch: string;
  readonly rule: SubcommandRule;
  readonly state: StandardScanState;
}): number | null {
  const { args, index, arg, pos, ch, rule, state } = params;
  if (ch === "R") {
    const tail = extractShortClusterTail(args, index, arg, pos);
    state.rawRepos.push(tail.value);
    return tail.nextIdx;
  }
  if (rule.fileFlag !== undefined && state.fileShortSet.has(ch)) {
    const tail = extractShortClusterTail(args, index, arg, pos);
    recordFileFlagValue(rule.fileFlag.label, tail.value, state);
    return tail.nextIdx;
  }
  const tf = state.textShortMap.get(ch);
  if (tf !== undefined) {
    const tail = extractShortClusterTail(args, index, arg, pos);
    state.matchedAny = true;
    if (tail.value.length > 0) state.inlineTexts.push({ kind: "flag", label: tf.label, text: tail.value });
    return tail.nextIdx;
  }
  if (state.otherShortSet.has(ch)) {
    const tail = extractShortClusterTail(args, index, arg, pos);
    applyOtherShortFlag(ch, tail.value, rule, state);
    return tail.nextIdx;
  }
  if (rule.supportsFill === true && ch === "f") { state.fillsFromGit = true; state.matchedAny = true; return null; }
  if (ch === "h") { state.sawStandaloneHelp = true; return null; }
  if (state.boolShortSet.has(ch)) return null;
  state.unrecognizedFlag ??= `-${ch}`;
  return index + 1;
}

function stepStandardShortCluster(
  args: readonly string[],
  index: number,
  arg: string,
  rule: SubcommandRule,
  state: StandardScanState,
): number {
  for (let pos = 1; pos < arg.length; pos += 1) {
    const ch = arg[pos];
    if (ch === undefined) break;
    const consumedNext = applyShortClusterChar({ args, index, arg, pos, ch, rule, state });
    if (consumedNext !== null) return consumedNext;
    if (!/^[A-Za-z]$/u.test(ch)) break;
  }
  return index + 1;
}

function stepFillSpecificArg(
  args: readonly string[],
  index: number,
  arg: string,
  state: StandardScanState,
): number | null {
  if (FILL_LONG_FLAGS.has(arg)) {
    state.fillsFromGit = true;
    state.matchedAny = true;
    return index + 1;
  }
  const baseMatch = matchValueFlag(args, index, ["--base"], ["B"]);
  if (baseMatch !== null) {
    if (baseMatch.value.length > 0) state.baseBranch = baseMatch.value;
    return baseMatch.nextIndex;
  }
  const headMatch = matchValueFlag(args, index, ["--head"], ["H"]);
  if (headMatch !== null) {
    state.headBranch = headMatch.value;
    return headMatch.nextIndex;
  }
  return null;
}

function stepStandardArg(
  args: readonly string[],
  index: number,
  arg: string,
  rule: SubcommandRule,
  state: StandardScanState,
): number {
  if (arg === "--help" || arg === "-h") { state.sawStandaloneHelp = true; return index + 1; }
  if (rule.supportsFill === true) {
    const fillNext = stepFillSpecificArg(args, index, arg, state);
    if (fillNext !== null) return fillNext;
  }
  if (arg.startsWith("--")) return stepStandardLongFlag(args, index, arg, rule, state);
  if (arg.startsWith("-") && arg.length >= 2) return stepStandardShortCluster(args, index, arg, rule, state);
  state.positionals.push(arg);
  return index + 1;
}

function collectReleasePositionalAssets(state: StandardScanState): void {
  for (const rawAsset of state.positionals.slice(1)) {
    const hashIdx = rawAsset.indexOf("#");
    const pathText = hashIdx === -1 ? rawAsset : rawAsset.slice(0, hashIdx);
    const labelText = hashIdx === -1 ? "" : rawAsset.slice(hashIdx + 1);
    if (pathText.length > 0) {
      state.fileRefs.push({ kind: "release_asset", label: "release asset", pathText });
      state.matchedAny = true;
    }
    if (labelText.length > 0) {
      state.inlineTexts.push({ kind: "release_asset_label", label: "release asset label", text: labelText });
      state.matchedAny = true;
    }
  }
}

export function scanStandardGhRule(
  rest: readonly string[],
  rule: SubcommandRule,
  leadingRepos: readonly string[],
): StandardRuleScanOutput {
  const textShortMap = new Map<string, FlagSpec>();
  for (const tf of rule.textFlags) {
    for (const sc of tf.short) textShortMap.set(sc, tf);
  }
  const state: StandardScanState = {
    inlineTexts: [], fileRefs: [], positionals: [], rawRepos: [...leadingRepos],
    textShortMap, fileShortSet: new Set(rule.fileFlag?.short ?? []),
    otherShortSet: new Set(rule.otherValueShort ?? []),
    boolLongSet: new Set([...(rule.boolLong ?? []), "--help"]),
    boolShortSet: new Set(rule.boolShort ?? []),
    readsStdin: false, matchedAny: false, fillsFromGit: false,
    baseBranch: undefined, headBranch: undefined,
    sawStandaloneHelp: false, unrecognizedFlag: undefined,
  };
  scanArgsWithDoubleDash(
    rest,
    (arg) => { state.positionals.push(arg); },
    (i, arg) => stepStandardArg(rest, i, arg, rule, state),
  );
  const partitioned = partitionPositionalUrlRepos(
    state.positionals,
    rule.positionalUrlRepoMode ?? "none",
  );
  state.rawRepos.push(...partitioned.overrideRepos);
  if (rule.positionalFilesAfterFirst === true && state.positionals.length > 1) {
    collectReleasePositionalAssets(state);
  }
  const hasPayload =
    state.inlineTexts.length > 0 || state.fileRefs.length > 0 || state.readsStdin || state.fillsFromGit;
  const isHelpOnly = state.sawStandaloneHelp && !hasPayload;
  const isOutbound = !isHelpOnly && (!rule.requireFlagMatch || state.matchedAny);
  return {
    inlineTexts: state.inlineTexts,
    fileRefs: state.fileRefs,
    rawRepos: state.rawRepos,
    auxiliaryRepos: partitioned.auxiliaryRepos,
    readsStdin: state.readsStdin,
    fillsFromGit: state.fillsFromGit,
    ...(state.baseBranch !== undefined ? { baseBranch: state.baseBranch } : {}),
    ...(state.headBranch !== undefined ? { headBranch: state.headBranch } : {}),
    isOutbound,
    ...(isHelpOnly ? { sawHelp: true } : {}),
    ...(state.unrecognizedFlag !== undefined ? { unrecognizedFlag: state.unrecognizedFlag } : {}),
  };
}
