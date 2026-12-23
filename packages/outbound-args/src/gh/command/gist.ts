import type { RawGhOutboundExtract } from "./api.ts";
import {
  extractShortClusterTail,
  matchBooleanLongFlag,
  matchValueFlag,
  scanArgsWithDoubleDash,
} from "../rules/flags.ts";
import type { GhFileRefItem, GhInlineTextItem, GhSentNameItem } from "../rules/rules.ts";
import { globPart, pushSentFileName, sentNamesPart } from "./sent-names.ts";

interface GistScanState {
  readsStdin: boolean;
  sawStandaloneHelp: boolean;
  unrecognizedFlag: string | undefined;
  readonly inlineTexts: GhInlineTextItem[];
  readonly fileRefs: GhFileRefItem[];
  readonly sentNames: GhSentNameItem[];
}

const HELP_LONG: ReadonlySet<string> = new Set(["--help"]);
const GIST_CREATE_BOOL_LONG: ReadonlySet<string> = new Set(["--public", "--web"]);
const GIST_EDIT_BOOL_LONG: ReadonlySet<string> = new Set();

interface GistScanContext {
  readonly stdinIsTTY: boolean;
  /** `--help` 写在 `create` 前面，如 `gh gist --help create`。 */
  readonly sawLeadingHelp: boolean;
}

function recordGistAddValue(val: string, state: GistScanState): void {
  if (val === "-") state.readsStdin = true;
  else if (val.length > 0) {
    state.fileRefs.push({ kind: "flag", label: "--add", pathText: val });
    pushSentFileName(state.sentNames, val);
  }
}

function applyGistShortChar(params: {
  readonly action: "create" | "new" | "edit";
  readonly args: readonly string[];
  readonly index: number;
  readonly arg: string;
  readonly pos: number;
  readonly ch: string;
  readonly state: GistScanState;
}): number | null {
  const { action, args, index, arg, pos, ch, state } = params;
  if (ch === "h") { state.sawStandaloneHelp = true; return null; }
  if (action !== "edit" && (ch === "p" || ch === "w")) return null;
  if (ch === "d" || ch === "f") {
    const tail = extractShortClusterTail(args, index, arg, pos);
    if (tail.value.length > 0) {
      state.inlineTexts.push({ kind: "flag", label: ch === "d" ? "--desc" : "--filename", text: tail.value });
    }
    return tail.nextIdx;
  }
  if (action === "edit" && (ch === "a" || ch === "r")) {
    const tail = extractShortClusterTail(args, index, arg, pos);
    if (ch === "a") recordGistAddValue(tail.value, state);
    return tail.nextIdx;
  }
  state.unrecognizedFlag ??= `-${ch}`;
  return index + 1;
}

function stepGistShortCluster(
  action: "create" | "new" | "edit",
  args: readonly string[],
  index: number,
  arg: string,
  state: GistScanState,
): number {
  for (let pos = 1; pos < arg.length; pos += 1) {
    const ch = arg[pos];
    if (ch === undefined) break;
    const next = applyGistShortChar({ action, args, index, arg, pos, ch, state });
    if (next !== null) return next;
  }
  return index + 1;
}

function stepGistEditLongFlag(
  args: readonly string[],
  index: number,
  state: GistScanState,
): number | null {
  const add = matchValueFlag(args, index, ["--add"], []);
  if (add !== null) {
    recordGistAddValue(add.value, state);
    return add.nextIndex;
  }
  const rem = matchValueFlag(args, index, ["--remove"], []);
  return rem !== null ? rem.nextIndex : null;
}

function stepGistLongFlag(
  action: "create" | "new" | "edit",
  args: readonly string[],
  index: number,
  arg: string,
  state: GistScanState,
): number {
  // 同一个开关写几次，gh 认最后一次：`--help --help=false` 是真的要发。
  if (matchBooleanLongFlag(arg, HELP_LONG)) { state.sawStandaloneHelp = arg !== "--help=false"; return index + 1; }
  const desc = matchValueFlag(args, index, ["--desc"], []);
  if (desc !== null) {
    if (desc.value.length > 0) state.inlineTexts.push({ kind: "flag", label: "--desc", text: desc.value });
    return desc.nextIndex;
  }
  const fname = matchValueFlag(args, index, ["--filename"], []);
  if (fname !== null) {
    if (fname.value.length > 0) state.inlineTexts.push({ kind: "flag", label: "--filename", text: fname.value });
    return fname.nextIndex;
  }
  if (action === "edit") {
    const editNext = stepGistEditLongFlag(args, index, state);
    if (editNext !== null) return editNext;
  }
  const boolSet = action === "edit" ? GIST_EDIT_BOOL_LONG : GIST_CREATE_BOOL_LONG;
  if (matchBooleanLongFlag(arg, boolSet)) return index + 1;
  state.unrecognizedFlag ??= arg;
  return index + 1;
}

function collectGistTargets(
  action: "create" | "new" | "edit",
  positionals: readonly string[],
  readsStdinWithoutFile: boolean,
  state: GistScanState,
): void {
  const fileTargets = action === "edit" ? positionals.slice(1, 2) : positionals;
  if (action !== "edit" && fileTargets.length === 0) {
    if (readsStdinWithoutFile) state.readsStdin = true;
    return;
  }
  for (const target of fileTargets) {
    if (target === "-") state.readsStdin = true;
    else if (target.length > 0) {
      // edit 的第二个位置参数只发内容：文件名用 --filename / --add 的，也不展开通配符。
      const isCreate = action !== "edit";
      state.fileRefs.push({
        kind: "gist_file", label: "gist file", pathText: target,
        ...(isCreate ? globPart(target) : {}),
      });
      if (isCreate) pushSentFileName(state.sentNames, target);
    }
  }
}

export function inspectGhGistArgs(
  action: "create" | "new" | "edit",
  args: readonly string[],
  context: GistScanContext,
): RawGhOutboundExtract {
  const state: GistScanState = {
    readsStdin: false, sawStandaloneHelp: false, unrecognizedFlag: undefined,
    inlineTexts: [], fileRefs: [], sentNames: [],
  };
  const positionals: string[] = [];
  scanArgsWithDoubleDash(
    args,
    (arg) => { positionals.push(arg); },
    (i, arg) => {
      if (arg.startsWith("--")) return stepGistLongFlag(action, args, i, arg, state);
      if (arg.startsWith("-") && arg.length >= 2) return stepGistShortCluster(action, args, i, arg, state);
      positionals.push(arg);
      return i + 1;
    },
  );
  if (state.unrecognizedFlag !== undefined) {
    return {
      isOutbound: false, summary: `gh gist ${action}`, inlineTexts: [], fileRefs: [],
      readsStdin: false, rawRepos: [], unrecognizedFlag: state.unrecognizedFlag,
    };
  }
  // 只看说明时 gh 不读标准输入；跟着去读，调用方不关就会一直等。
  const showsHelp = state.sawStandaloneHelp || context.sawLeadingHelp;
  collectGistTargets(action, positionals, !context.stdinIsTTY && !showsHelp, state);
  if (state.sawStandaloneHelp && state.inlineTexts.length === 0 && state.fileRefs.length === 0 && !state.readsStdin) {
    return { isOutbound: false, summary: "", inlineTexts: [], fileRefs: [], readsStdin: false, rawRepos: [] };
  }
  return {
    isOutbound: true,
    summary: `gh gist ${action}`,
    inlineTexts: state.inlineTexts,
    fileRefs: state.fileRefs,
    ...sentNamesPart(state.sentNames),
    readsStdin: state.readsStdin,
    rawRepos: [],
  };
}
