import {
  parseGhRepoRef,
  parseGhRepoRefForHosts,
  resolveEffectiveGhHosts,
  type GhRepoCheckResult,
  type ParsedGhRepoRef,
} from "./repo-ref.ts";

type EnvMap = Readonly<Record<string, string | undefined>>;

export type BoundRepoAliasesInput = string | readonly string[] | undefined;

export type BoundRepoAliasesResult =
  | { readonly ok: true; readonly aliases: readonly ParsedGhRepoRef[] }
  | { readonly ok: false; readonly detail: string };

export interface BoundRepoSet {
  readonly primary: ParsedGhRepoRef;
  readonly entries: readonly ParsedGhRepoRef[];
  readonly canonicals: ReadonlySet<string>;
  readonly hosts: ReadonlySet<string>;
  readonly expectedLabel: string;
}

export type BoundRepoSetResult =
  | { readonly ok: true; readonly set: BoundRepoSet }
  | { readonly ok: false; readonly detail: string };

function pushUniqueRepo(
  target: ParsedGhRepoRef[],
  seen: Set<string>,
  entry: ParsedGhRepoRef,
): void {
  if (seen.has(entry.canonical)) return;
  seen.add(entry.canonical);
  target.push(entry);
}

/**
 * Returns `true` when `boundRepoAliases` contains any non-empty input value
 * (including invalid or whitespace-separated segments like `","`).
 */
export function hasNonEmptyBoundRepoAliases(raw: BoundRepoAliasesInput): boolean {
  if (raw === undefined) return false;
  return typeof raw === "string" ? raw.trim().length > 0 : raw.length > 0;
}

/**
 * Parses bound repository aliases from either a comma-separated environment string
 * or a string array. Fails closed on any empty segment between commas or invalid
 * repository specifier so typos cannot be silently ignored.
 */
export function parseBoundRepoAliases(raw: BoundRepoAliasesInput): BoundRepoAliasesResult {
  if (raw === undefined) return { ok: true, aliases: [] };
  let items: readonly string[];
  if (typeof raw === "string") {
    if (raw.trim().length === 0) return { ok: true, aliases: [] };
    items = raw.split(",");
  } else {
    items = raw;
  }

  const aliases: ParsedGhRepoRef[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        detail: typeof raw === "string" ? raw : "(empty alias entry)",
      };
    }
    const parsed = parseGhRepoRef(trimmed);
    if (parsed === null) {
      return { ok: false, detail: trimmed };
    }
    pushUniqueRepo(aliases, seen, parsed);
  }
  return { ok: true, aliases };
}

/**
 * Resolves `boundRepo` and optional `boundRepoAliases` into a normalized
 * equivalence set. Fails closed if the primary repo or any alias is invalid,
 * or if any alias uses a different host than the primary repo.
 */
export function resolveBoundRepoSet(
  boundRepo: string,
  boundRepoAliases?: BoundRepoAliasesInput,
): BoundRepoSetResult {
  const primary = parseGhRepoRef(boundRepo);
  if (primary === null) return { ok: false, detail: boundRepo };

  const aliasesRes = parseBoundRepoAliases(boundRepoAliases);
  if (!aliasesRes.ok) return { ok: false, detail: aliasesRes.detail };

  const entries: ParsedGhRepoRef[] = [];
  const canonicals = new Set<string>();
  pushUniqueRepo(entries, canonicals, primary);
  for (const alias of aliasesRes.aliases) {
    if (alias.host !== primary.host) {
      return {
        ok: false,
        detail: `alias host ${alias.host} does not match bound repo host ${primary.host}: ${alias.canonical}`,
      };
    }
    pushUniqueRepo(entries, canonicals, alias);
  }
  const hosts = new Set(entries.map((entry) => entry.host));
  return {
    ok: true,
    set: {
      primary,
      entries,
      canonicals,
      hosts,
      expectedLabel: entries.map((entry) => entry.canonical).join(" | "),
    },
  };
}

function collectCandidateRepos(rawRepos: readonly string[], env?: EnvMap): readonly string[] {
  if (rawRepos.length > 0) return rawRepos;
  const envRepo = env?.["GH_REPO"]?.trim();
  if (envRepo !== undefined && envRepo.length > 0) return [envRepo];
  return [];
}

export function checkHostsAgainstBoundSet(
  boundSet: BoundRepoSet,
  env: EnvMap | undefined,
  hostnames: readonly string[] | undefined,
): GhRepoCheckResult | null {
  if (hostnames !== undefined) {
    const badHost = hostnames.find((h) => !boundSet.hosts.has(h.trim().toLowerCase()));
    if (badHost !== undefined) {
      return {
        ok: false,
        code: "repo_mismatch",
        detail: `${badHost} not in ${boundSet.expectedLabel}`,
        expected: boundSet.expectedLabel,
        actual: badHost,
      };
    }
  }
  const envHost = env?.["GH_HOST"]?.trim().toLowerCase();
  if (envHost !== undefined && envHost.length > 0 && !boundSet.hosts.has(envHost)) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: `${envHost} not in ${boundSet.expectedLabel}`,
      expected: boundSet.expectedLabel,
      actual: envHost,
    };
  }
  return null;
}

function verifyAuxiliaryReposAgainstBoundSet(
  boundSet: BoundRepoSet,
  auxiliaryRepos: readonly string[] | undefined,
  effectiveHosts: readonly string[],
): GhRepoCheckResult | null {
  if (auxiliaryRepos === undefined || auxiliaryRepos.length === 0) return null;
  for (const raw of auxiliaryRepos) {
    const parsedList = parseGhRepoRefForHosts(raw, effectiveHosts);
    if (parsedList === null) return { ok: false, code: "invalid_target_repo", detail: raw };
    const mismatch = checkRefsMatchBoundSet(parsedList, boundSet);
    if (mismatch !== null) return mismatch;
  }
  return null;
}

function checkRefsMatchBoundSet(
  refs: readonly ParsedGhRepoRef[],
  boundSet: BoundRepoSet,
): GhRepoCheckResult | null {
  const mismatch = refs.find((ref) => !boundSet.canonicals.has(ref.canonical));
  if (mismatch === undefined) return null;
  return {
    ok: false,
    code: "repo_mismatch",
    detail: `${mismatch.canonical} !== ${boundSet.expectedLabel}`,
    expected: boundSet.expectedLabel,
    actual: mismatch.canonical,
  };
}

function evaluateCandidateTargets(params: {
  readonly candidates: readonly string[];
  readonly effectiveHosts: readonly string[];
  readonly boundSet: BoundRepoSet | undefined;
}): GhRepoCheckResult {
  let targetRepo: ParsedGhRepoRef | undefined;
  const allRefs: ParsedGhRepoRef[] = [];
  for (const raw of params.candidates) {
    const parsedList = parseGhRepoRefForHosts(raw, params.effectiveHosts);
    const parsed = parsedList?.[0];
    if (parsedList === null || parsed === undefined) {
      return { ok: false, code: "invalid_target_repo", detail: raw };
    }
    if (targetRepo !== undefined && targetRepo.canonical !== parsed.canonical) {
      const bothInBoundSet =
        params.boundSet !== undefined &&
        params.boundSet.canonicals.has(targetRepo.canonical) &&
        params.boundSet.canonicals.has(parsed.canonical);
      if (!bothInBoundSet) {
        return {
          ok: false,
          code: "conflicting_target_repo",
          detail: `${targetRepo.canonical} vs ${parsed.canonical}`,
          expected: targetRepo.canonical,
          actual: parsed.canonical,
        };
      }
    }
    allRefs.push(...parsedList);
    targetRepo = parsed;
  }
  if (params.boundSet !== undefined) {
    const mismatch = checkRefsMatchBoundSet(allRefs, params.boundSet);
    if (mismatch !== null) return mismatch;
  }
  return { ok: true, ...(targetRepo !== undefined ? { targetRepo } : {}) };
}

export function resolveOptionalBoundSet(
  boundRepo: string | undefined,
  boundRepoAliases: BoundRepoAliasesInput,
): { readonly ok: true; readonly set?: BoundRepoSet } | { readonly ok: false; readonly err: GhRepoCheckResult } {
  if (boundRepo === undefined) {
    if (hasNonEmptyBoundRepoAliases(boundRepoAliases)) {
      return {
        ok: false,
        err: {
          ok: false,
          code: "invalid_target_repo",
          detail: "ORCA_BOARD_BOUND_REPO_ALIASES requires ORCA_BOARD_BOUND_REPO",
        },
      };
    }
    return { ok: true };
  }
  const resolved = resolveBoundRepoSet(boundRepo, boundRepoAliases);
  if (!resolved.ok) {
    return { ok: false, err: { ok: false, code: "invalid_target_repo", detail: resolved.detail } };
  }
  return { ok: true, set: resolved.set };
}

/**
 * Validates all extracted `-R`/`--repo`/repo-bearing positional targets (or `GH_REPO`
 * when no repo-overriding argument was supplied) and optional auxiliary positional URLs
 * against an optional bound project repository equivalence set (`boundRepo` plus
 * optional `boundRepoAliases`). Shorthand `OWNER/REPO` targets resolve against all
 * effective hosts (`--hostname` / `GH_HOST`, or `github.com` when neither is set).
 */
export function verifyGhTargetRepo(params: {
  readonly rawRepos: readonly string[];
  readonly auxiliaryRepos?: readonly string[];
  readonly hostnames?: readonly string[];
  readonly env?: EnvMap;
  readonly boundRepo?: string;
  readonly boundRepoAliases?: BoundRepoAliasesInput;
}): GhRepoCheckResult {
  const boundRes = resolveOptionalBoundSet(params.boundRepo, params.boundRepoAliases);
  if (!boundRes.ok) return boundRes.err;
  const boundSet = boundRes.set;
  const effectiveHosts = resolveEffectiveGhHosts(params.hostnames, params.env);

  const candidateRes = evaluateCandidateTargets({
    candidates: collectCandidateRepos(params.rawRepos, params.env),
    effectiveHosts,
    boundSet,
  });
  if (!candidateRes.ok || boundSet === undefined) return candidateRes;

  const hostErr = checkHostsAgainstBoundSet(boundSet, params.env, params.hostnames);
  if (hostErr !== null) return hostErr;

  return verifyAuxiliaryReposAgainstBoundSet(boundSet, params.auxiliaryRepos, effectiveHosts) ?? candidateRes;
}
