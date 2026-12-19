import {
  resolveOptionalBoundSet,
  checkHostsAgainstBoundSet,
  type BoundRepoAliasesInput,
  type BoundRepoSet,
} from "./bound-repo.ts";
import {
  matchApiEndpointRepo,
  resolveEffectiveGhHosts,
  type GhRepoCheckResult,
} from "./repo-ref.ts";

type EnvMap = Readonly<Record<string, string | undefined>>;

function collectApiHostnames(
  hostname: string | undefined,
  hostnames: readonly string[] | undefined,
): readonly string[] | undefined {
  if (hostnames === undefined && hostname === undefined) return undefined;
  return [...(hostnames ?? []), ...(hostname !== undefined ? [hostname] : [])];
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
  readonly hostnames?: readonly string[];
  readonly env?: EnvMap;
  readonly boundRepo?: string;
  readonly boundRepoAliases?: BoundRepoAliasesInput;
}): GhRepoCheckResult {
  const boundRes = resolveOptionalBoundSet(params.boundRepo, params.boundRepoAliases);
  if (!boundRes.ok) return boundRes.err;
  const boundSet = boundRes.set;
  if (boundSet === undefined) return { ok: true };

  const explicitHostnames = collectApiHostnames(params.hostname, params.hostnames);
  const hostErr = checkHostsAgainstBoundSet(boundSet, params.env, explicitHostnames);
  if (hostErr !== null) return hostErr;

  if (params.endpoints.length === 0) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: "missing api endpoint",
      expected: boundSet.expectedLabel,
    };
  }
  const effectiveHosts = resolveEffectiveGhHosts(explicitHostnames, params.env);
  let lastTarget = boundSet.primary;
  for (const endpoint of params.endpoints) {
    for (const defaultHost of effectiveHosts) {
      const check = verifySingleApiEndpoint(endpoint, defaultHost, boundSet);
      if (!check.ok) return check;
      if (check.targetRepo !== undefined) lastTarget = check.targetRepo;
    }
  }
  return { ok: true, targetRepo: lastTarget };
}
