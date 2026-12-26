import {
  LocalProjectIdSchema,
  MachineCodeSchema,
  RemoteRepoProjectIdSchema,
  type LocalProjectId,
  type MachineCode,
  type RemoteRepoProjectId,
} from "../shared/identifiers.ts";
import { sha256Hex } from "../shared/sha256.ts";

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
  // https://docs.github.com/en/authentication/troubleshooting-ssh/using-ssh-over-the-https-port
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

export function deriveRemoteProjectIdFromNormalized(
  normalizedRemote: string,
): RemoteRepoProjectId {
  const hash = sha256Hex(`remote_repo:${normalizedRemote}`).slice(0, 24);
  return RemoteRepoProjectIdSchema.parse(`repo:${hash}`);
}

export function deriveRemoteProjectId(
  rawOriginUrl: string,
): RemoteRepoProjectId | null {
  const normalized = normalizeGitRemoteUrl(rawOriginUrl);
  if (normalized === null) {
    return null;
  }
  return deriveRemoteProjectIdFromNormalized(normalized);
}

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
