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
 * Returns `true` when `raw` is a hostless `OWNER/REPO` shorthand specifier whose
 * target host depends on `--hostname`, `GH_HOST`, or the enclosing remote URL.
 */
export function isShorthandGhRepoRef(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\s?#]/u.test(trimmed)) return false;
  if (trimmed.includes("://") || /^[^/]+:/u.test(trimmed)) return false;
  return trimmed.split("/").length === 2;
}

/**
 * Parses a GitHub CLI repository specifier (`OWNER/REPO`, `HOST/OWNER/REPO`,
 * HTTPS URL, or SSH URL) into a normalized canonical form. Shorthand
 * `OWNER/REPO` inputs resolve against `defaultHost` (defaults to `github.com`).
 */
export function parseGhRepoRef(raw: string, defaultHost = "github.com"): ParsedGhRepoRef | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\s?#]/u.test(trimmed)) return null;

  if (trimmed.includes("://") || /^[^/]+:/u.test(trimmed)) {
    return parseUrlStyleRepoRef(trimmed);
  }
  const parts = trimmed.split("/");
  if (parts.length === 2) {
    return buildNormalizedRepoRef(defaultHost.trim(), parts[0] ?? "", parts[1] ?? "");
  }
  if (parts.length === 3) {
    const host = parts[0] ?? "";
    if (!host.includes(".") && host.toLowerCase() !== "localhost") return null;
    return buildNormalizedRepoRef(host, parts[1] ?? "", parts[2] ?? "");
  }
  return null;
}

/**
 * Resolves a repository target or resource URL against a list of effective hosts:
 * shorthand `OWNER/REPO` inputs expand once per host; explicit refs resolve once.
 */
export function parseGhRepoRefForHosts(
  raw: string,
  effectiveHosts: readonly string[],
): readonly ParsedGhRepoRef[] | null {
  if (!isShorthandGhRepoRef(raw)) {
    const parsed = parseGhRepoRef(raw) ?? extractGhRepoFromResourceUrl(raw);
    return parsed === null ? null : [parsed];
  }
  const refs: ParsedGhRepoRef[] = [];
  for (const host of effectiveHosts) {
    const parsed = parseGhRepoRef(raw, host);
    if (parsed === null) return null;
    refs.push(parsed);
  }
  return refs;
}

/**
 * Returns the deduplicated list of non-empty lowercased hosts implied by
 * explicit `--hostname` flags and `GH_HOST`, falling back to `["github.com"]`.
 */
export function resolveEffectiveGhHosts(
  hostnames: readonly string[] | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): readonly string[] {
  const hosts: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined): void => {
    const norm = raw?.trim().toLowerCase() ?? "";
    if (norm.length === 0 || seen.has(norm)) return;
    seen.add(norm);
    hosts.push(norm);
  };
  if (hostnames !== undefined) {
    for (const h of hostnames) add(h);
  }
  add(env?.["GH_HOST"]);
  return hosts.length > 0 ? hosts : ["github.com"];
}

function hasUnsafeApiPath(rawPath: string, cleanPath: string): boolean {
  const withoutTrailingSlash = cleanPath.endsWith("/") ? cleanPath.slice(0, -1) : cleanPath;
  return (
    rawPath.includes("%") ||
    rawPath.includes("\\") ||
    withoutTrailingSlash.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..")
  );
}

export function matchApiEndpointRepo(path: string): {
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
