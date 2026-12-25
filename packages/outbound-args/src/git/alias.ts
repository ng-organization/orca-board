export const MAX_GIT_ALIAS_DEPTH = 8;

export type SplitAliasResult =
  | { readonly ok: true; readonly tokens: readonly string[] }
  | { readonly ok: false; readonly reason: "empty" | "unclosed_quote" | "trailing_backslash" };

export type GitAliasLookupResult =
  | { readonly kind: "found"; readonly value: string }
  | { readonly kind: "not_found" }
  | { readonly kind: "error"; readonly message: string };

export type GitAliasLookupFn = (params: {
  readonly aliasName: string;
  readonly lookupArgs: readonly string[];
}) => GitAliasLookupResult | Promise<GitAliasLookupResult>;

export function isShellAlias(rawValue: string): boolean {
  return rawValue.trimStart().startsWith("!");
}

interface AliasTokenizerState {
  readonly tokens: string[];
  current: string;
  hasToken: boolean;
  quote: "'" | '"' | null;
}

function consumeEscapedChar(
  raw: string,
  index: number,
  state: AliasTokenizerState,
): number | "trailing_backslash" {
  const next = raw[index + 1];
  if (next === undefined) return "trailing_backslash";
  state.current += next;
  state.hasToken = true;
  return index + 2;
}

function stepQuotedChar(
  raw: string,
  index: number,
  ch: string,
  state: AliasTokenizerState,
): number | "trailing_backslash" {
  if (state.quote === "'") {
    if (ch === "'") state.quote = null;
    else state.current += ch;
    return index + 1;
  }
  if (ch === '"') {
    state.quote = null;
    return index + 1;
  }
  if (ch === "\\") return consumeEscapedChar(raw, index, state);
  state.current += ch;
  return index + 1;
}

function stepUnquotedChar(
  raw: string,
  index: number,
  ch: string,
  state: AliasTokenizerState,
): number | "trailing_backslash" {
  if (ch === "'" || ch === '"') {
    state.quote = ch;
    state.hasToken = true;
    return index + 1;
  }
  if (ch === "\\") return consumeEscapedChar(raw, index, state);
  if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
    if (state.hasToken) {
      state.tokens.push(state.current);
      state.current = "";
      state.hasToken = false;
    }
    return index + 1;
  }
  state.current += ch;
  state.hasToken = true;
  return index + 1;
}

/**
 * Splits a non-shell Git alias string into argv tokens following Git's
 * `split_cmdline` quoting and backslash-escaping semantics.
 */
export function splitGitAliasCommandLine(raw: string): SplitAliasResult {
  const state: AliasTokenizerState = { tokens: [], current: "", hasToken: false, quote: null };
  for (let i = 0; i < raw.length; ) {
    const ch = raw[i];
    if (ch === undefined) break;
    const next =
      state.quote !== null
        ? stepQuotedChar(raw, i, ch, state)
        : stepUnquotedChar(raw, i, ch, state);
    if (next === "trailing_backslash") return { ok: false, reason: "trailing_backslash" };
    i = next;
  }
  if (state.quote !== null) return { ok: false, reason: "unclosed_quote" };
  if (state.hasToken) state.tokens.push(state.current);
  if (state.tokens.length === 0) return { ok: false, reason: "empty" };
  return { ok: true, tokens: state.tokens };
}

/**
 * Builds a hardened read-only `git config --get-regexp` argv that reads both
 * spellings of an alias (`alias.<name>` and `alias.<name>.command`) from
 * repo/global/system configuration using already-parsed `-C` directory paths
 * (never re-scanning raw global args) while disabling hooks/fsmonitor/pager.
 */
export function buildGitAliasLookupArgs(
  chdirPaths: readonly string[],
  aliasName: string,
): readonly string[] {
  const chdirArgs: string[] = [];
  for (const dir of chdirPaths) {
    chdirArgs.push("-C", dir);
  }
  return [
    ...chdirArgs,
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.pager=cat",
    "config",
    "--null",
    "--get-regexp",
    "--",
    `^alias\\.(${escapeEre(aliasName.toLowerCase())}|${escapeEre(aliasName)}\\.command)$`,
  ];
}

function escapeEre(raw: string): string {
  return raw.replace(/[\\^$.[\]|()*+?{}]/gu, "\\$&");
}

/** Reads `config --null --get-regexp` output; like git, the last matching entry wins. */
export function parseGitAliasLookupOutput(stdout: string): string | null {
  const last = stdout.split("\0").findLast((entry) => entry.length > 0);
  if (last === undefined) return null;
  const nl = last.indexOf("\n");
  return nl === -1 ? "" : last.slice(nl + 1);
}
