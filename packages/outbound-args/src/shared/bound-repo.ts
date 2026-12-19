import {
  extractGhRepoFromResourceUrl,
  matchApiEndpointRepo,
  parseGhRepoRef,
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
 * equivalence set. Fails closed if the primary repo or any alias is invalid.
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

function checkHostsAgainstBoundSet(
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
): GhRepoCheckResult | null {
  if (auxiliaryRepos === undefined || auxiliaryRepos.length === 0) return null;
  for (const raw of auxiliaryRepos) {
    const parsed = parseGhRepoRef(raw) ?? extractGhRepoFromResourceUrl(raw);
    if (parsed === null) return { ok: false, code: "invalid_target_repo", detail: raw };
    if (!boundSet.canonicals.has(parsed.canonical)) {
      return {
        ok: false,
        code: "repo_mismatch",
        detail: `${parsed.canonical} !== ${boundSet.expectedLabel}`,
        expected: boundSet.expectedLabel,
        actual: parsed.canonical,
      };
    }
  }
  return null;
}

function evaluateCandidateTargets(params: {
  readonly candidates: readonly string[];
  readonly boundSet: BoundRepoSet | undefined;
}): GhRepoCheckResult {
  let targetRepo: ParsedGhRepoRef | undefined;
  for (const raw of params.candidates) {
    const parsed = parseGhRepoRef(raw) ?? extractGhRepoFromResourceUrl(raw);
    if (parsed === null) return { ok: false, code: "invalid_target_repo", detail: raw };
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
    targetRepo = parsed;
  }
  if (
    params.boundSet !== undefined &&
    targetRepo !== undefined &&
    !params.boundSet.canonicals.has(targetRepo.canonical)
  ) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: `${targetRepo.canonical} !== ${params.boundSet.expectedLabel}`,
      expected: params.boundSet.expectedLabel,
      actual: targetRepo.canonical,
    };
  }
  return { ok: true, ...(targetRepo !== undefined ? { targetRepo } : {}) };
}

/**
 * Validates all extracted `-R`/`--repo`/repo-bearing positional targets (or `GH_REPO`
 * when no repo-overriding argument was supplied) and optional auxiliary positional URLs
 * against an optional bound project repository equivalence set (`boundRepo` plus
 * optional `boundRepoAliases`).
 */
export function verifyGhTargetRepo(params: {
  readonly rawRepos: readonly string[];
  readonly auxiliaryRepos?: readonly string[];
  readonly hostnames?: readonly string[];
  readonly env?: EnvMap;
  readonly boundRepo?: string;
  readonly boundRepoAliases?: BoundRepoAliasesInput;
}): GhRepoCheckResult {
  let boundSet: BoundRepoSet | undefined;
  if (params.boundRepo !== undefined) {
    const resolved = resolveBoundRepoSet(params.boundRepo, params.boundRepoAliases);
    if (!resolved.ok) return { ok: false, code: "invalid_target_repo", detail: resolved.detail };
    boundSet = resolved.set;
  }

  const candidateRes = evaluateCandidateTargets({
    candidates: collectCandidateRepos(params.rawRepos, params.env),
    boundSet,
  });
  if (!candidateRes.ok || boundSet === undefined) return candidateRes;

  const hostErr = checkHostsAgainstBoundSet(boundSet, params.env, params.hostnames);
  if (hostErr !== null) return hostErr;

  const auxErr = verifyAuxiliaryReposAgainstBoundSet(boundSet, params.auxiliaryRepos);
  return auxErr ?? candidateRes;
}

function normalizeApiHost(rawHost: string | undefined, env?: EnvMap): string {
  const candidate = rawHost?.trim() ?? env?.["GH_HOST"]?.trim();
  return candidate !== undefined && candidate.length > 0 ? candidate.toLowerCase() : "github.com";
}

function verifySingleApiEndpoint(
  endpoint: string,
  defaultHost: string,
  boundSet: BoundRepoSet,
): GhRepoCheckResult {
  let host = defaultHost;
  let path = endpoint.trim();
  const fullUrl = /^https?:\/\/([^/?#\s]+)(\/[^?#\s]*)?/iu.exec(path);
  if (fullUrl !== null) {
    host = (fullUrl[1] ?? "").toLowerCase();
    path = fullUrl[2] ?? "";
  }
  const matchingBound = boundSet.entries.filter(
    (entry) => host === entry.host || host === `api.${entry.host}`,
  );
  if (matchingBound.length === 0) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: `${host} not in ${boundSet.expectedLabel}`,
      expected: boundSet.expectedLabel,
      actual: host,
    };
  }
  const cleanPath = path.replace(/^\/+/u, "").replace(/[?#].*$/u, "");
  const matched = matchApiEndpointRepo(path);
  if (matched === null) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: endpoint,
      expected: boundSet.expectedLabel,
      actual: cleanPath.length > 0 ? cleanPath : endpoint,
    };
  }
  const fallbackHost = matchingBound[0]?.host ?? boundSet.primary.host;
  if (matched.isPlaceholder) return { ok: true, targetRepo: matchingBound[0] ?? boundSet.primary };
  const exactMatch = matchingBound.find(
    (entry) => entry.owner === matched.epOwner && entry.repo === matched.epRepo,
  );
  if (exactMatch === undefined) {
    const actual = `${fallbackHost}/${matched.epOwner}/${matched.epRepo}`;
    return {
      ok: false,
      code: "repo_mismatch",
      detail: `${actual} !== ${boundSet.expectedLabel}`,
      expected: boundSet.expectedLabel,
      actual,
    };
  }
  return { ok: true, targetRepo: exactMatch };
}

/**
 * Verifies `gh api` endpoints and `--hostname`/`GH_HOST` when `boundRepo` is set:
 * every endpoint must target `repos/<owner>/<repo>/...` within the bound repository
 * equivalence set (rejecting `graphql` and non-repo/cross-repo endpoints).
 */
export function verifyGhApiBoundRepo(params: {
  readonly endpoints: readonly string[];
  readonly hostname?: string;
  readonly env?: EnvMap;
  readonly boundRepo?: string;
  readonly boundRepoAliases?: BoundRepoAliasesInput;
}): GhRepoCheckResult {
  if (params.boundRepo === undefined) return { ok: true };
  const resolved = resolveBoundRepoSet(params.boundRepo, params.boundRepoAliases);
  if (!resolved.ok) return { ok: false, code: "invalid_target_repo", detail: resolved.detail };
  const boundSet = resolved.set;

  const defaultHost = normalizeApiHost(params.hostname, params.env);
  if (!boundSet.hosts.has(defaultHost)) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: `${defaultHost} not in ${boundSet.expectedLabel}`,
      expected: boundSet.expectedLabel,
      actual: defaultHost,
    };
  }
  if (params.endpoints.length === 0) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: "missing api endpoint",
      expected: boundSet.expectedLabel,
    };
  }
  let lastTarget = boundSet.primary;
  for (const endpoint of params.endpoints) {
    const check = verifySingleApiEndpoint(endpoint, defaultHost, boundSet);
    if (!check.ok) return check;
    if (check.targetRepo !== undefined) lastTarget = check.targetRepo;
  }
  return { ok: true, targetRepo: lastTarget };
}
