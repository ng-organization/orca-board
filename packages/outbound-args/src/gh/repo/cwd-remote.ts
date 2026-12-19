import {
  resolveBoundRepoSet,
  type BoundRepoAliasesInput,
  type BoundRepoSet,
} from "./bound-repo.ts";
import {
  GH_NON_REPO_CONTEXT_GROUPS,
  GH_NON_REPO_CONTEXT_SUBCOMMANDS,
} from "../rules/flags.ts";
import { isShorthandGhRepoRef, parseGhRepoRef } from "./repo-ref.ts";

export function hasNonEmptyGhRepoEnv(env: Readonly<Record<string, string | undefined>> | undefined): boolean {
  const envRepo = env?.["GH_REPO"]?.trim();
  return envRepo !== undefined && envRepo.length > 0;
}

export function resolveUsesCwdRepoPart(params: {
  readonly group: string;
  readonly action: string;
  readonly hasExplicitRepo: boolean;
  readonly sawHelp: boolean;
  readonly requiresRepoContext?: boolean;
}): { readonly usesCwdRepo?: true } {
  if (params.requiresRepoContext === false) return {};
  const nonRepo =
    GH_NON_REPO_CONTEXT_GROUPS.has(params.group) ||
    GH_NON_REPO_CONTEXT_SUBCOMMANDS.has(`${params.group}:${params.action}`);
  return !params.hasExplicitRepo && !params.sawHelp && !nonRepo ? { usesCwdRepo: true } : {};
}

export interface GitRemoteConfigEntry {
  readonly name: string;
  readonly urls: readonly string[];
  readonly pushUrls: readonly string[];
  readonly ghResolved: readonly string[];
}

export type CwdRemoteCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "invalid_target_repo" | "repo_mismatch";
      readonly detail: string;
      readonly expected?: string;
      readonly actual?: string;
    };

const REMOTE_VERBOSE_LINE_RE = /^([^\t]+)\t(.*) \((fetch|push)\)(?: \[[^\]]+\])?$/u;
const REMOTE_VERBOSE_EMPTY_URL_LINE_RE = /^([^\t]+)\t$/u;
const GH_RESOLVED_KEY_RE = /^remote\.(.+)\.gh-resolved$/iu;

export type ParseGitRemotesResult =
  | { readonly ok: true; readonly remotes: readonly GitRemoteConfigEntry[] }
  | { readonly ok: false; readonly detail: string };

interface MutableRemoteEntry {
  readonly urls: string[];
  readonly pushUrls: string[];
  readonly ghResolved: string[];
}

function getOrCreateRemote(
  byName: Map<string, MutableRemoteEntry>,
  name: string,
): MutableRemoteEntry {
  const existing = byName.get(name);
  if (existing !== undefined) return existing;
  const created: MutableRemoteEntry = { urls: [], pushUrls: [], ghResolved: [] };
  byName.set(name, created);
  return created;
}

function recordVerboseRemoteLine(
  line: string,
  byName: Map<string, MutableRemoteEntry>,
): string | null {
  if (REMOTE_VERBOSE_EMPTY_URL_LINE_RE.test(line)) return null;
  const match = REMOTE_VERBOSE_LINE_RE.exec(line);
  const name = match?.[1] ?? "";
  if (match === null || name.length === 0) {
    return `unrecognized git remote -v line: ${line}`;
  }
  const url = (match[2] ?? "").trim();
  const kind = match[3];
  if (url.length === 0) return null;
  const entry = getOrCreateRemote(byName, name);
  if (kind === "fetch") entry.urls.push(url);
  else if (kind === "push") entry.pushUrls.push(url);
  return null;
}

function recordGhResolvedRecord(
  record: string,
  byName: Map<string, MutableRemoteEntry>,
): void {
  const nl = record.indexOf("\n");
  if (nl === -1) return;
  const value = record.slice(nl + 1).trim();
  if (value.length === 0) return;
  const match = GH_RESOLVED_KEY_RE.exec(record.slice(0, nl));
  const name = match?.[1] ?? "";
  if (match === null || name.length === 0) return;
  getOrCreateRemote(byName, name).ghResolved.push(value);
}

/**
 * Merges `git remote -v` output (which applies `url.*.insteadOf` and
 * `url.*.pushInsteadOf` rewrites and appends optional ` [<filter>]` tags for
 * partial clones) with NUL-delimited `git config --get-regexp --null
 * '^remote\..*\.gh-resolved$'` output. Fails closed on any unrecognized
 * non-empty `git remote -v` line other than empty-URL entries.
 */
export function parseGitRemoteVerboseAndGhResolved(
  remoteVerboseRaw: string,
  ghResolvedRaw: string,
): ParseGitRemotesResult {
  const byName = new Map<string, MutableRemoteEntry>();
  for (const rawLine of remoteVerboseRaw.split(/\r?\n/u)) {
    if (rawLine.length === 0) continue;
    const lineErr = recordVerboseRemoteLine(rawLine, byName);
    if (lineErr !== null) return { ok: false, detail: lineErr };
  }
  for (const record of ghResolvedRaw.split("\0")) {
    if (record.length > 0) recordGhResolvedRecord(record, byName);
  }
  return {
    ok: true,
    remotes: [...byName.entries()].map(([name, entry]) => ({
      name,
      urls: entry.urls,
      pushUrls: entry.pushUrls,
      ghResolved: entry.ghResolved,
    })),
  };
}

function mismatchResult(
  boundSet: BoundRepoSet,
  detail: string,
  actual?: string,
): CwdRemoteCheckResult {
  return {
    ok: false,
    code: "repo_mismatch",
    detail,
    expected: boundSet.expectedLabel,
    ...(actual !== undefined ? { actual } : {}),
  };
}

function allRemoteUrls(remote: GitRemoteConfigEntry): readonly string[] {
  return [...remote.urls, ...remote.pushUrls];
}

function checkRemoteUrlsMatchBound(
  remoteName: string,
  urls: readonly string[],
  boundSet: BoundRepoSet,
): CwdRemoteCheckResult | null {
  for (const url of urls) {
    const parsed = parseGhRepoRef(url);
    if (parsed === null || !boundSet.canonicals.has(parsed.canonical)) {
      const actual = parsed?.canonical ?? url;
      return mismatchResult(
        boundSet,
        `remote ${remoteName}: ${actual} !== ${boundSet.expectedLabel}`,
        actual,
      );
    }
  }
  return null;
}

function checkRemoteMatchesBound(
  remote: GitRemoteConfigEntry,
  boundSet: BoundRepoSet,
): CwdRemoteCheckResult | null {
  const urls = allRemoteUrls(remote);
  if (urls.length === 0) {
    return mismatchResult(boundSet, `remote ${remote.name} has no configured URL`);
  }
  return checkRemoteUrlsMatchBound(remote.name, urls, boundSet);
}

function collectRemoteHosts(remote: GitRemoteConfigEntry): readonly string[] | null {
  const urls = allRemoteUrls(remote);
  if (urls.length === 0) return null;
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    const parsed = parseGhRepoRef(url);
    if (parsed === null) return null;
    if (!seen.has(parsed.host)) {
      seen.add(parsed.host);
      hosts.push(parsed.host);
    }
  }
  return hosts;
}

function ghResolvedMismatch(
  boundSet: BoundRepoSet,
  remoteName: string,
  val: string,
  actual: string,
  reason = `!== ${boundSet.expectedLabel}`,
): { readonly isBase: false; readonly err: CwdRemoteCheckResult } {
  return {
    isBase: false,
    err: mismatchResult(boundSet, `remote.${remoteName}.gh-resolved=${val} ${reason}`, actual),
  };
}

function verifySingleGhResolvedValue(
  remote: GitRemoteConfigEntry,
  val: string,
  boundSet: BoundRepoSet,
): { readonly isBase: boolean; readonly err: CwdRemoteCheckResult | null } {
  const lower = val.toLowerCase();
  if (lower === "base") {
    return { isBase: true, err: checkRemoteMatchesBound(remote, boundSet) };
  }
  if (lower === "other") return { isBase: false, err: null };

  const isShorthand = isShorthandGhRepoRef(val);
  const parsedVal = parseGhRepoRef(val);
  if (parsedVal === null) return ghResolvedMismatch(boundSet, remote.name, val, val);
  const remoteHosts = collectRemoteHosts(remote);
  if (remoteHosts === null) {
    return ghResolvedMismatch(
      boundSet,
      remote.name,
      val,
      isShorthand ? val : parsedVal.canonical,
      "has no resolvable remote URL host",
    );
  }
  if (
    !isShorthand &&
    (!boundSet.hosts.has(parsedVal.host) || remoteHosts.some((host) => host !== parsedVal.host))
  ) {
    return ghResolvedMismatch(
      boundSet,
      remote.name,
      val,
      parsedVal.canonical,
      `host ${parsedVal.host} does not match remote URL host or bound repo`,
    );
  }
  for (const host of remoteHosts) {
    const combined = parseGhRepoRef(`${parsedVal.owner}/${parsedVal.repo}`, host);
    if (combined === null || !boundSet.canonicals.has(combined.canonical)) {
      return ghResolvedMismatch(boundSet, remote.name, val, combined?.canonical ?? val);
    }
  }
  return { isBase: false, err: null };
}

function verifyWithGhResolved(
  remotes: readonly GitRemoteConfigEntry[],
  boundSet: BoundRepoSet,
): CwdRemoteCheckResult | null {
  let hasAnyGhResolved = false;
  let hasResolvedBase = false;
  for (const remote of remotes) {
    for (const rawVal of remote.ghResolved) {
      const val = rawVal.trim();
      if (val.length === 0) continue;
      hasAnyGhResolved = true;
      const checked = verifySingleGhResolvedValue(remote, val, boundSet);
      if (checked.err !== null) return checked.err;
      if (checked.isBase) hasResolvedBase = true;
    }
  }
  if (!hasAnyGhResolved) return null;
  if (!hasResolvedBase) {
    return mismatchResult(boundSet, "gh-resolved is configured without base locked to bound repo");
  }
  return { ok: true };
}

/**
 * Verifies the git remotes of the current working directory against the bound
 * repository equivalence set (`boundRepo` plus optional `boundRepoAliases`)
 * when a `gh` command relies on cwd repository context.
 *
 * - Zero remotes: allowed (preserves non-remote repo behavior).
 * - Any `remote.<name>.gh-resolved`: every `base` remote's URLs (`url` and
 *   `pushurl`) and every non-`other` explicit repo value must resolve (with its
 *   `owner`/`repo` paired against every URL host of that remote) to an entry in
 *   the bound equivalence set, and at least one `base` must be locked to the
 *   bound equivalence set.
 * - No `gh-resolved`: every configured remote URL (`url` and `pushurl`) must
 *   resolve to an entry in the bound equivalence set, and at least one URL must
 *   exist.
 */
export function verifyCwdGitRemotesAgainstBoundRepo(params: {
  readonly boundRepo: string;
  readonly boundRepoAliases?: BoundRepoAliasesInput;
  readonly remotes: readonly GitRemoteConfigEntry[];
}): CwdRemoteCheckResult {
  const resolved = resolveBoundRepoSet(params.boundRepo, params.boundRepoAliases);
  if (!resolved.ok) {
    return { ok: false, code: "invalid_target_repo", detail: resolved.detail };
  }
  const boundSet = resolved.set;
  if (params.remotes.length === 0) return { ok: true };

  const resolvedDecision = verifyWithGhResolved(params.remotes, boundSet);
  if (resolvedDecision !== null) return resolvedDecision;

  let matchedBound = false;
  for (const remote of params.remotes) {
    const urls = allRemoteUrls(remote);
    const err = checkRemoteUrlsMatchBound(remote.name, urls, boundSet);
    if (err !== null) return err;
    if (urls.length > 0) matchedBound = true;
  }
  if (!matchedBound) {
    return mismatchResult(boundSet, "no configured remote URL resolves to bound repo");
  }
  return { ok: true };
}
