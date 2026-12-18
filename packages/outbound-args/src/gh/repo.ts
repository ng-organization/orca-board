import type { EnvRecord } from "../git/argv.ts";

export interface ParsedGhRepoRef {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly canonical: string;
}

export type GhRepoCheckResult =
  | { readonly ok: true; readonly targetRepo?: ParsedGhRepoRef }
  | {
      readonly ok: false;
      readonly code: "invalid_target_repo" | "conflicting_target_repo" | "repo_mismatch";
      readonly detail: string;
      readonly expected?: string;
      readonly actual?: string;
    };

const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/iu;
const OWNER_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/iu;
const REPO_RE = /^[a-z0-9._-]+$/iu;

function buildNormalizedRepoRef(
  rawHost: string,
  rawOwner: string,
  rawRepo: string,
): ParsedGhRepoRef | null {
  const host = rawHost.toLowerCase();
  const owner = rawOwner.toLowerCase();
  const repoWithoutGit = rawRepo.toLowerCase().endsWith(".git")
    ? rawRepo.slice(0, -4).toLowerCase()
    : rawRepo.toLowerCase();
  if (
    !HOST_RE.test(host) ||
    !OWNER_RE.test(owner) ||
    repoWithoutGit.length === 0 ||
    !REPO_RE.test(repoWithoutGit) ||
    repoWithoutGit === "." ||
    repoWithoutGit === ".."
  ) {
    return null;
  }
  return {
    host,
    owner,
    repo: repoWithoutGit,
    canonical: `${host}/${owner}/${repoWithoutGit}`,
  };
}

function parseUrlStyleRepoRef(trimmed: string): ParsedGhRepoRef | null {
  const scpMatch = /^(?:[^@/\s]+@)?([a-z0-9.-]+):([^/\s]+)\/([^/\s]+)$/iu.exec(trimmed);
  if (scpMatch !== null) {
    return buildNormalizedRepoRef(scpMatch[1] ?? "", scpMatch[2] ?? "", scpMatch[3] ?? "");
  }
  const sshMatch = /^ssh:\/\/(?:[^@/\s]+@)?([a-z0-9.-]+(?::\d{1,5})?)\/([^/\s]+)\/([^/\s]+?)\/?$/iu.exec(
    trimmed,
  );
  if (sshMatch !== null) {
    return buildNormalizedRepoRef(sshMatch[1] ?? "", sshMatch[2] ?? "", sshMatch[3] ?? "");
  }
  const httpMatch = /^https?:\/\/([a-z0-9.-]+(?::\d{1,5})?)\/([^/\s]+)\/([^/\s]+?)\/?$/iu.exec(
    trimmed,
  );
  if (httpMatch !== null) {
    return buildNormalizedRepoRef(httpMatch[1] ?? "", httpMatch[2] ?? "", httpMatch[3] ?? "");
  }
  return null;
}

/**
 * Extracts `<host>/<owner>/<repo>` from a full GitHub resource URL such as
 * `https://github.com/org/repo/issues/1` or `https://github.com/org/repo/pull/2`.
 * Fails closed (`null`) on userinfo (`@`), `%` encoding, backslashes, empty
 * path segments (`//`), or `.`/`..` traversal segments anywhere in host/path.
 */
export function extractGhRepoFromResourceUrl(raw: string): ParsedGhRepoRef | null {
  const trimmed = raw.trim();
  const m = /^https?:\/\/([^/?#\s]+)(\/[^?#\s]*)(?:[?#][^\s]*)?$/iu.exec(trimmed);
  if (m === null) return null;
  const host = m[1] ?? "";
  const rawPath = m[2] ?? "";
  if (host.includes("%") || host.includes("\\") || rawPath.includes("%") || rawPath.includes("\\")) {
    return null;
  }
  const withoutTrailingSlash = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const segments = withoutTrailingSlash.slice(1).split("/");
  if (segments.length < 2) return null;
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return null;
  }
  return buildNormalizedRepoRef(host, segments[0] ?? "", segments[1] ?? "");
}

/**
 * Parses a GitHub CLI repository specifier (`OWNER/REPO`, `HOST/OWNER/REPO`,
 * HTTPS URL, or SSH URL) into a normalized canonical form.
 */
export function parseGhRepoRef(raw: string): ParsedGhRepoRef | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\s?#]/u.test(trimmed)) return null;

  if (trimmed.includes("://") || /^[^/]+:/u.test(trimmed)) {
    return parseUrlStyleRepoRef(trimmed);
  }
  const parts = trimmed.split("/");
  if (parts.length === 2) {
    return buildNormalizedRepoRef("github.com", parts[0] ?? "", parts[1] ?? "");
  }
  if (parts.length === 3) {
    const host = parts[0] ?? "";
    if (!host.includes(".") && host.toLowerCase() !== "localhost") return null;
    return buildNormalizedRepoRef(host, parts[1] ?? "", parts[2] ?? "");
  }
  return null;
}

function collectCandidateRepos(rawRepos: readonly string[], env?: EnvRecord): readonly string[] {
  if (rawRepos.length > 0) return rawRepos;
  const envRepo = env?.["GH_REPO"]?.trim();
  if (envRepo !== undefined && envRepo.length > 0) return [envRepo];
  return [];
}

function verifyAgainstBoundRepo(
  boundRepo: string,
  targetRepo: ParsedGhRepoRef | undefined,
  env: EnvRecord | undefined,
  hostnames?: readonly string[],
): GhRepoCheckResult {
  const bound = parseGhRepoRef(boundRepo);
  if (bound === null) {
    return { ok: false, code: "invalid_target_repo", detail: boundRepo };
  }
  if (hostnames !== undefined) {
    const badHost = hostnames.find((h) => h.trim().toLowerCase() !== bound.host);
    if (badHost !== undefined) {
      return {
        ok: false,
        code: "repo_mismatch",
        detail: `${badHost} !== ${bound.host}`,
        expected: bound.canonical,
        actual: badHost,
      };
    }
  }
  const envHost = env?.["GH_HOST"]?.trim().toLowerCase();
  if (envHost !== undefined && envHost.length > 0 && envHost !== bound.host) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: `${envHost} !== ${bound.host}`,
      expected: bound.canonical,
      actual: envHost,
    };
  }
  if (targetRepo !== undefined && targetRepo.canonical !== bound.canonical) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: `${targetRepo.canonical} !== ${bound.canonical}`,
      expected: bound.canonical,
      actual: targetRepo.canonical,
    };
  }
  return { ok: true, ...(targetRepo !== undefined ? { targetRepo } : {}) };
}

function verifyAuxiliaryReposAgainstBound(
  boundRepo: string,
  auxiliaryRepos: readonly string[] | undefined,
): GhRepoCheckResult {
  if (auxiliaryRepos === undefined || auxiliaryRepos.length === 0) return { ok: true };
  const bound = parseGhRepoRef(boundRepo);
  if (bound === null) return { ok: false, code: "invalid_target_repo", detail: boundRepo };
  for (const raw of auxiliaryRepos) {
    const parsed = parseGhRepoRef(raw) ?? extractGhRepoFromResourceUrl(raw);
    if (parsed === null) return { ok: false, code: "invalid_target_repo", detail: raw };
    if (parsed.canonical !== bound.canonical) {
      return {
        ok: false, code: "repo_mismatch",
        detail: `${parsed.canonical} !== ${bound.canonical}`,
        expected: bound.canonical, actual: parsed.canonical,
      };
    }
  }
  return { ok: true };
}

/**
 * Validates all extracted `-R`/`--repo`/repo-bearing positional targets (or `GH_REPO`
 * when no repo-overriding argument was supplied) and optional auxiliary positional URLs
 * against an optional bound project repository.
 */
export function verifyGhTargetRepo(params: {
  readonly rawRepos: readonly string[];
  readonly auxiliaryRepos?: readonly string[];
  readonly hostnames?: readonly string[];
  readonly env?: EnvRecord;
  readonly boundRepo?: string;
}): GhRepoCheckResult {
  const candidates = collectCandidateRepos(params.rawRepos, params.env);
  let targetRepo: ParsedGhRepoRef | undefined;

  for (const raw of candidates) {
    const parsed = parseGhRepoRef(raw) ?? extractGhRepoFromResourceUrl(raw);
    if (parsed === null) return { ok: false, code: "invalid_target_repo", detail: raw };
    if (targetRepo !== undefined && targetRepo.canonical !== parsed.canonical) {
      return {
        ok: false, code: "conflicting_target_repo",
        detail: `${targetRepo.canonical} vs ${parsed.canonical}`,
        expected: targetRepo.canonical, actual: parsed.canonical,
      };
    }
    targetRepo = parsed;
  }

  if (params.boundRepo !== undefined) {
    const primary = verifyAgainstBoundRepo(params.boundRepo, targetRepo, params.env, params.hostnames);
    if (!primary.ok) return primary;
    const aux = verifyAuxiliaryReposAgainstBound(params.boundRepo, params.auxiliaryRepos);
    return aux.ok ? primary : aux;
  }
  return { ok: true, ...(targetRepo !== undefined ? { targetRepo } : {}) };
}

function normalizeApiHost(rawHost: string | undefined, env?: EnvRecord): string {
  const candidate = rawHost?.trim() ?? env?.["GH_HOST"]?.trim();
  return candidate !== undefined && candidate.length > 0 ? candidate.toLowerCase() : "github.com";
}

function hasUnsafeApiPath(rawPath: string, cleanPath: string): boolean {
  const withoutTrailingSlash = cleanPath.endsWith("/") ? cleanPath.slice(0, -1) : cleanPath;
  return (
    rawPath.includes("%") ||
    rawPath.includes("\\") ||
    withoutTrailingSlash.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..")
  );
}

function matchApiEndpointRepo(path: string): {
  readonly epOwner: string;
  readonly epRepo: string;
  readonly isPlaceholder: boolean;
} | null {
  const cleanPath = path.replace(/^\/+/u, "").replace(/[?#].*$/u, "");
  const repoMatch = hasUnsafeApiPath(path, cleanPath)
    ? null
    : /^repos\/([^/]+)\/([^/]+)(?:\/|$)/iu.exec(cleanPath);
  if (repoMatch === null) return null;
  const epOwner = (repoMatch[1] ?? "").toLowerCase();
  const epRepo = (repoMatch[2] ?? "").toLowerCase();
  const isPlaceholder =
    (epOwner === ":owner" || epOwner === "{owner}") &&
    (epRepo === ":repo" || epRepo === "{repo}");
  return { epOwner, epRepo, isPlaceholder };
}

/**
 * Returns `true` when a `gh api` endpoint uses `:owner/:repo` or
 * `{owner}/{repo}` placeholders and therefore depends on the current
 * directory's git remote.
 */
export function isApiEndpointRepoPlaceholder(endpoint: string): boolean {
  let path = endpoint.trim();
  const fullUrl = /^https?:\/\/([^/?#\s]+)(\/[^?#\s]*)?/iu.exec(path);
  if (fullUrl !== null) path = fullUrl[2] ?? "";
  return matchApiEndpointRepo(path)?.isPlaceholder === true;
}

function verifySingleApiEndpoint(
  endpoint: string,
  defaultHost: string,
  bound: ParsedGhRepoRef,
): GhRepoCheckResult {
  let host = defaultHost;
  let path = endpoint.trim();
  const fullUrl = /^https?:\/\/([^/?#\s]+)(\/[^?#\s]*)?/iu.exec(path);
  if (fullUrl !== null) {
    host = (fullUrl[1] ?? "").toLowerCase();
    path = fullUrl[2] ?? "";
  }
  if (host !== bound.host && host !== `api.${bound.host}`) {
    return { ok: false, code: "repo_mismatch", detail: `${host} !== ${bound.host}`, expected: bound.canonical, actual: host };
  }
  const cleanPath = path.replace(/^\/+/u, "").replace(/[?#].*$/u, "");
  const matched = matchApiEndpointRepo(path);
  if (matched === null) {
    return { ok: false, code: "repo_mismatch", detail: endpoint, expected: bound.canonical, actual: cleanPath.length > 0 ? cleanPath : endpoint };
  }
  if (matched.isPlaceholder) return { ok: true, targetRepo: bound };
  if (matched.epOwner !== bound.owner || matched.epRepo !== bound.repo) {
    const actual = `${bound.host}/${matched.epOwner}/${matched.epRepo}`;
    return { ok: false, code: "repo_mismatch", detail: `${actual} !== ${bound.canonical}`, expected: bound.canonical, actual };
  }
  return { ok: true, targetRepo: bound };
}

/**
 * Verifies `gh api` endpoints and `--hostname`/`GH_HOST` when `boundRepo` is set:
 * every endpoint must target `repos/<boundOwner>/<boundRepo>/...` on the bound host
 * (rejecting `graphql` and non-repo/cross-repo endpoints).
 */
export function verifyGhApiBoundRepo(params: {
  readonly endpoints: readonly string[];
  readonly hostname?: string;
  readonly env?: EnvRecord;
  readonly boundRepo?: string;
}): GhRepoCheckResult {
  if (params.boundRepo === undefined) return { ok: true };
  const bound = parseGhRepoRef(params.boundRepo);
  if (bound === null) return { ok: false, code: "invalid_target_repo", detail: params.boundRepo };
  const defaultHost = normalizeApiHost(params.hostname, params.env);
  if (defaultHost !== bound.host) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: `${defaultHost} !== ${bound.host}`,
      expected: bound.canonical,
      actual: defaultHost,
    };
  }
  if (params.endpoints.length === 0) {
    return {
      ok: false,
      code: "repo_mismatch",
      detail: "missing api endpoint",
      expected: bound.canonical,
    };
  }
  for (const endpoint of params.endpoints) {
    const check = verifySingleApiEndpoint(endpoint, defaultHost, bound);
    if (!check.ok) return check;
  }
  return { ok: true, targetRepo: bound };
}
