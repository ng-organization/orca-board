import {
  GH_API_READ_METHODS,
  extractShortClusterTail,
  matchBooleanLongFlag,
  matchValueFlag,
  mayTurnHelpOff,
  scanArgsWithDoubleDash,
} from "../rules/flags.ts";
import type { GhFileRefItem, GhInlineTextItem, GhSentNameItem } from "../rules/rules.ts";

export interface RawGhOutboundExtract {
  readonly isOutbound: boolean;
  readonly summary: string;
  readonly inlineTexts: readonly GhInlineTextItem[];
  readonly fileRefs: readonly GhFileRefItem[];
  readonly sentNames?: readonly GhSentNameItem[];
  readonly readsStdin: boolean;
  readonly rawRepos: readonly string[];
  readonly endpoints?: readonly string[];
  readonly hostname?: string;
  readonly hostnames?: readonly string[];
  readonly sawHelp?: boolean;
  readonly unrecognizedFlag?: string;
}

const API_BOOL_LONG = new Set([
  "--allow-escape-sequences",
  "--include",
  "--paginate",
  "--silent",
  "--slurp",
  "--verbose",
  "--help",
]);
const API_OTHER_VALUE_LONG = ["--cache", "--jq", "--preview", "--template"] as const;
const API_OTHER_VALUE_SHORT = new Set(["q", "p", "t"]);

interface ApiScanState {
  explicitMethod: string | undefined;
  /**
   * 方法写在连写短参数里又带 `=`，如 `-iX=GET`。字段本来就查，它只管一件事：这种写法不带字段时，也查网址路径。
   * 删掉它，`-iX=GET` 加有脏内容的路径会从拦变成放；等 #1299 把网址路径都查上再删。
   */
  sawClusteredMethodWithEquals: boolean;
  readonly hostnames: string[];
  hasWritePayload: boolean;
  hasHeader: boolean;
  readsStdin: boolean;
  sawStandaloneHelp: boolean;
  unrecognizedFlag: string | undefined;
  readonly inlineTexts: GhInlineTextItem[];
  readonly endpoints: string[];
  readonly fileRefs: GhFileRefItem[];
}

function recordApiFieldValue(rawValue: string, state: ApiScanState): void {
  const eq = rawValue.indexOf("=");
  const val = eq === -1 ? rawValue : rawValue.slice(eq + 1);
  if (val.startsWith("@")) {
    const target = val.slice(1);
    if (target === "-") state.readsStdin = true;
    else if (target.length > 0) {
      state.fileRefs.push({ kind: "api_field_file", label: "-F @file", pathText: target });
    }
  } else if (rawValue.length > 0) {
    state.inlineTexts.push({ kind: "flag", label: "--field", text: rawValue });
  }
}

function applyApiShortValue(ch: string, val: string, state: ApiScanState): void {
  if (ch === "X") state.explicitMethod = val.trim().toUpperCase();
  else if (ch === "H") {
    state.hasHeader = true;
    if (val.length > 0) state.inlineTexts.push({ kind: "flag", label: "--header", text: val });
  } else if (ch === "F") {
    state.hasWritePayload = true;
    recordApiFieldValue(val, state);
  } else if (ch === "f") {
    state.hasWritePayload = true;
    if (val.length > 0) state.inlineTexts.push({ kind: "flag", label: "--raw-field", text: val });
  }
}

function stepApiShortCluster(
  args: readonly string[],
  index: number,
  arg: string,
  state: ApiScanState,
): number {
  for (let pos = 1; pos < arg.length; pos += 1) {
    const ch = arg[pos];
    if (ch === undefined) break;
    if (ch === "i") continue;
    if (ch === "h") { state.sawStandaloneHelp = true; continue; }
    if (ch === "X" || ch === "H" || ch === "F" || ch === "f" || API_OTHER_VALUE_SHORT.has(ch)) {
      const tail = extractShortClusterTail(args, index, arg, pos);
      if (ch === "X" && pos > 1 && arg[pos + 1] === "=") state.sawClusteredMethodWithEquals = true;
      applyApiShortValue(ch, tail.value, state);
      return tail.nextIdx;
    }
    state.unrecognizedFlag ??= `-${ch}`;
    return index + 1;
  }
  return index + 1;
}

function stepApiPayloadLongFlags(
  args: readonly string[],
  index: number,
  state: ApiScanState,
): number | null {
  const inputFlag = matchValueFlag(args, index, ["--input"], []);
  if (inputFlag !== null) {
    state.hasWritePayload = true;
    if (inputFlag.value === "-") state.readsStdin = true;
    else if (inputFlag.value.length > 0) {
      state.fileRefs.push({ kind: "flag", label: "--input", pathText: inputFlag.value });
    }
    return inputFlag.nextIndex;
  }
  const fieldFlag = matchValueFlag(args, index, ["--field"], []);
  if (fieldFlag !== null) {
    state.hasWritePayload = true;
    recordApiFieldValue(fieldFlag.value, state);
    return fieldFlag.nextIndex;
  }
  const rawFieldFlag = matchValueFlag(args, index, ["--raw-field"], []);
  if (rawFieldFlag !== null) {
    state.hasWritePayload = true;
    if (rawFieldFlag.value.length > 0) {
      state.inlineTexts.push({ kind: "flag", label: "--raw-field", text: rawFieldFlag.value });
    }
    return rawFieldFlag.nextIndex;
  }
  return null;
}

function stepApiLongFlag(
  args: readonly string[],
  index: number,
  arg: string,
  state: ApiScanState,
): number {
  if (arg === "--help") { state.sawStandaloneHelp = true; return index + 1; }
  const methodFlag = matchValueFlag(args, index, ["--method"], []);
  if (methodFlag !== null) {
    state.explicitMethod = methodFlag.value.trim().toUpperCase();
    return methodFlag.nextIndex;
  }
  const hostFlag = matchValueFlag(args, index, ["--hostname"], []);
  if (hostFlag !== null) { state.hostnames.push(hostFlag.value); return hostFlag.nextIndex; }
  const headerFlag = matchValueFlag(args, index, ["--header"], []);
  if (headerFlag !== null) {
    state.hasHeader = true;
    if (headerFlag.value.length > 0) state.inlineTexts.push({ kind: "flag", label: "--header", text: headerFlag.value });
    return headerFlag.nextIndex;
  }
  const payloadNext = stepApiPayloadLongFlags(args, index, state);
  if (payloadNext !== null) return payloadNext;
  const other = matchValueFlag(args, index, API_OTHER_VALUE_LONG, []);
  if (other !== null) return other.nextIndex;
  if (matchBooleanLongFlag(arg, API_BOOL_LONG)) return index + 1;
  state.unrecognizedFlag ??= arg;
  return index + 1;
}

function finalizeApiExtract(state: ApiScanState): RawGhOutboundExtract {
  const lastHost = state.hostnames[state.hostnames.length - 1];
  const hostPart =
    state.hostnames.length > 0
      ? { hostnames: state.hostnames, ...(lastHost !== undefined ? { hostname: lastHost } : {}) }
      : {};
  const helpPart = state.sawStandaloneHelp ? { sawHelp: true } : {};
  if (state.unrecognizedFlag !== undefined) {
    return {
      isOutbound: false, summary: "gh api", inlineTexts: [], fileRefs: [],
      readsStdin: false, rawRepos: [], endpoints: state.endpoints,
      ...hostPart, ...helpPart, unrecognizedFlag: state.unrecognizedFlag,
    };
  }
  const effectiveMethod =
    state.explicitMethod !== undefined && state.explicitMethod.length > 0
      ? state.explicitMethod
      : state.hasWritePayload ? "POST" : "GET";
  const hasQueryEndpoint = state.endpoints.some((e) => e.includes("?"));
  const isWrite = !GH_API_READ_METHODS.has(effectiveMethod) || state.sawClusteredMethodWithEquals;
  // 写明 GET 也一样发得出去：字段（含 -F 的 @文件、@-）拼进网址，--input 当请求体。
  const sendsContent = state.inlineTexts.length > 0 || state.readsStdin || state.fileRefs.length > 0;
  if (!isWrite && !state.hasHeader && !hasQueryEndpoint && !sendsContent) {
    return {
      isOutbound: false, summary: "", inlineTexts: [], fileRefs: [],
      readsStdin: false, rawRepos: [], endpoints: state.endpoints, ...hostPart, ...helpPart,
    };
  }
  return {
    isOutbound: true,
    summary: `gh api (${effectiveMethod})`,
    inlineTexts: [
      ...state.endpoints.map((ep): GhInlineTextItem => ({ kind: "endpoint", label: "endpoint", text: ep })),
      ...state.inlineTexts,
    ],
    fileRefs: state.fileRefs,
    readsStdin: state.readsStdin,
    rawRepos: [],
    endpoints: state.endpoints,
    ...hostPart,
    ...helpPart,
  };
}

export function inspectGhApiArgs(args: readonly string[]): RawGhOutboundExtract {
  const state: ApiScanState = {
    explicitMethod: undefined, sawClusteredMethodWithEquals: false, hostnames: [], hasWritePayload: false,
    hasHeader: false, readsStdin: false, sawStandaloneHelp: false,
    unrecognizedFlag: undefined, inlineTexts: [], endpoints: [], fileRefs: [],
  };
  scanArgsWithDoubleDash(
    args,
    (arg) => { state.endpoints.push(arg); },
    (i, arg) => {
      if (arg.startsWith("--")) return stepApiLongFlag(args, i, arg, state);
      if (arg.startsWith("-") && arg.length >= 2) return stepApiShortCluster(args, i, arg, state);
      state.endpoints.push(arg);
      return i + 1;
    },
  );
  if (mayTurnHelpOff(args)) state.sawStandaloneHelp = false;
  return finalizeApiExtract(state);
}
