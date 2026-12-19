import {
  LocalProjectIdSchema,
  MachineCodeSchema,
  RemoteRepoProjectIdSchema,
  type LocalProjectId,
  type MachineCode,
  type RemoteRepoProjectId,
} from "../shared/identifiers.ts";
import { sha256Hex } from "../shared/sha256.ts";

/**
 * When a git repository defines multiple remotes, only `origin` is used to
 * identify a shared remote project across machines (ADR 0014); such a project
 * is displayed as the raw `origin` URL's last segment without `.git`.
 * Repositories whose `origin` is a local path or `file://` URL follow `origin`
 * upstream in the backend resolver (with hop limits and cycle detection),
 * remote-less nested repositories inherit their enclosing repository, and
 * repositories still without a usable remote fall back to `local` project
 * identification (display name: the main folder name).
 */
export const ORIGIN_REMOTE_NAME = "origin";

const ALLOWED_SCHEMES = new Set(["https:", "http:", "ssh:", "git:"]);
const DEFAULT_SCHEME_PORTS: Readonly<Record<string, string>> = {
  "https:": "443",
  "http:": "80",
  "ssh:": "22",
  "git:": "9418",
};

const SCP_REMOTE_PATTERN =
  /^(?:[^@\s/:]+@)?([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):([^\s]+)$/u;
const HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

interface ParsedRemote {
  readonly scheme: string;
  readonly host: string;
  readonly port: string;
  readonly rawPath: string;
}

function hasForbiddenRawPathSegment(trimmed: string): boolean {
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd === -1) {
    return false;
  }
  const pathStart = trimmed.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) {
    return false;
  }
  const rawPath = trimmed.slice(pathStart + 1);
  return rawPath.split("/").some((seg) => {
    const lower = seg.toLowerCase();
    return lower === "." || lower === ".." || lower === ".git";
  });
}

function parseUrlRemote(trimmed: string): ParsedRemote | null {
  if (hasForbiddenRawPathSegment(trimmed)) {
    return null;
  }
  const parsed = URL.parse(trimmed);
  if (parsed === null || !ALLOWED_SCHEMES.has(parsed.protocol)) {
    return null;
  }
  if (
    parsed.hostname.length === 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }
  return {
    scheme: parsed.protocol,
    host: parsed.hostname.toLowerCase(),
    port: parsed.port,
    rawPath: parsed.pathname,
  };
}

function parseScpRemote(trimmed: string): ParsedRemote | null {
  if (trimmed.includes("://") || /^[A-Za-z]:[\\/]/u.test(trimmed)) {
    return null;
  }
  const match = SCP_REMOTE_PATTERN.exec(trimmed);
  const rawHost = match?.[1];
  const rawPath = match?.[2];
  if (rawHost === undefined || rawPath === undefined) {
    return null;
  }
  const host = rawHost.toLowerCase();
  if (!host.includes(".")) {
    return null;
  }
  return {
    scheme: "ssh:",
    host,
    port: "",
    rawPath,
  };
}

function normalizeHostAndPort(
  scheme: string,
  host: string,
  port: string,
): string | null {
  if (!HOSTNAME_PATTERN.test(host)) {
    return null;
  }
  // GitHub official SSH-over-HTTPS endpoint (ssh://git@ssh.github.com:443/...)
  if (host === "ssh.github.com" && (port === "443" || port === "")) {
    return "github.com";
  }
  const defaultPort = DEFAULT_SCHEME_PORTS[scheme];
  const effectivePort =
    port.length === 0 || port === defaultPort ? "" : port;
  return effectivePort.length > 0 ? `${host}:${effectivePort}` : host;
}

function normalizeRepoPath(rawPath: string): string | null {
  if (rawPath.includes("\\") || /\s/u.test(rawPath)) {
    return null;
  }
  const strippedSlashes = rawPath.replace(/^\/+/u, "").replace(/\/+$/u, "");
  const lower = strippedSlashes.toLowerCase();
  const hasDotGitSuffix =
    lower.endsWith(".git") && !lower.endsWith("/.git") && lower !== ".git";
  const withoutGit = hasDotGitSuffix
    ? strippedSlashes.slice(0, -".git".length)
    : strippedSlashes;
  if (withoutGit.length === 0) {
    return null;
  }
  const segments = withoutGit.split("/");
  if (
    segments.some(
      (seg) =>
        seg.length === 0 ||
        seg === "." ||
        seg === ".." ||
        seg.toLowerCase() === ".git",
    )
  ) {
    return null;
  }
  return segments.map((seg) => seg.toLowerCase()).join("/");
}

/**
 * Normalizes a git `origin` remote URL across HTTPS, HTTP, SCP-style SSH,
 * `ssh://`, and `git://` formats into `<host[:port]>/<lowercase-path>`.
 * Strips auth/userinfo prefixes, default ports, case differences, trailing
 * slashes, and trailing `.git`. Returns `null` for local paths or invalid URLs.
 */
export function normalizeGitRemoteUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || /\s/u.test(trimmed)) {
    return null;
  }
  const parsed = trimmed.includes("://")
    ? parseUrlRemote(trimmed)
    : parseScpRemote(trimmed);
  if (parsed === null) {
    return null;
  }
  const hostPart = normalizeHostAndPort(
    parsed.scheme,
    parsed.host,
    parsed.port,
  );
  const pathPart = normalizeRepoPath(parsed.rawPath);
  if (hostPart === null || pathPart === null) {
    return null;
  }
  return `${hostPart}/${pathPart}`;
}

/**
 * Derives an opaque cross-machine `remote_repo` project ID (`repo:<24 hex>`)
 * from an already-normalized remote URL (`<host[:port]>/<lowercase-path>`).
 */
export function deriveRemoteProjectIdFromNormalized(
  normalizedRemote: string,
): RemoteRepoProjectId {
  const hash = sha256Hex(`remote_repo:${normalizedRemote}`).slice(0, 24);
  return RemoteRepoProjectIdSchema.parse(`repo:${hash}`);
}

/**
 * Derives an opaque cross-machine `remote_repo` project ID (`repo:<24 hex>`)
 * from a git `origin` remote URL. Returns `null` when the URL is invalid or
 * points to a local filesystem path.
 */
export function deriveRemoteProjectId(
  rawOriginUrl: string,
): RemoteRepoProjectId | null {
  const normalized = normalizeGitRemoteUrl(rawOriginUrl);
  if (normalized === null) {
    return null;
  }
  return deriveRemoteProjectIdFromNormalized(normalized);
}

/**
 * Derives an opaque machine-local project ID (`local:<machineCode>:<24 hex>`)
 * from an immutable machine code and canonical directory path. The raw path
 * is hashed and never embedded in the returned identifier.
 */
export function deriveLocalProjectId(
  machineCode: MachineCode,
  canonicalPath: string,
): LocalProjectId {
  const validMachine = MachineCodeSchema.parse(machineCode);
  const trimmed = canonicalPath.trim();
  if (trimmed.length === 0) {
    throw new Error("canonicalPath must be a non-empty string");
  }
  const normalizedPath =
    trimmed.length > 1 ? trimmed.replace(/[\\/]+$/u, "") : trimmed;
  const hash = sha256Hex(`local:${validMachine}:${normalizedPath}`).slice(
    0,
    24,
  );
  return LocalProjectIdSchema.parse(`local:${validMachine}:${hash}`);
}
