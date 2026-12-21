import { homedir, hostname } from "node:os";
import { redactTailscaleDomains } from "@orca-board/contract";

export interface RemoteMachineSanitizerEntry {
  readonly machineCode: string;
  readonly name: string;
  readonly host: string;
  readonly target: string;
}

export interface SanitizerContext {
  readonly homeDir: string;
  readonly hostName: string;
  readonly extraSecrets?: readonly string[];
  readonly remoteMachines?: readonly RemoteMachineSanitizerEntry[];
}

const MAX_FIELD_STRING_LEN = 1024;
const MAX_OBJECT_DEPTH = 4;
const ANSI_CSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "gu");
const FORMAT_CHAR_PATTERN = /\p{Cf}/gu;

/**
 * Keys whose values must never enter logs under ADR 0013 (status descriptions,
 * raw herdr status msg/title, and credentials).
 */
const OMITTED_LOG_KEYS: ReadonlySet<string> = new Set([
  "activity",
  "msg",
  "title",
  "statusmsg",
  "status_msg",
  "statusmessage",
  "statustitle",
  "status_title",
  "authorization",
  "token",
  "bearertoken",
  "bearer_token",
  "code",
  "onetimecode",
  "one_time_code",
  "password",
  "secret",
  "apikey",
  "api_key",
  "cookie",
]);

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/giu,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/gu,
  /\borca_[A-Za-z0-9._~+/-]{16,}\b/gu,
  /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/giu,
  /([?&](?:token|key|sig|signature|secret|password|auth)=)([^&\s]+)/giu,
];

const GENERIC_HOME_PATTERNS: readonly RegExp[] = [
  /file:\/\/\/(?:home|Users)\/[^/\s"'`]+/gu,
  /(?<![A-Za-z0-9._-])\/(?:home|Users)\/[^/\s"'`]+/gu,
  /[A-Za-z]:\\Users\\[^\\\s"'`]+/giu,
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function replaceLiteral(text: string, target: string, replacement: string): string {
  if (target.length === 0) return text;
  return text.split(target).join(replacement);
}

function scrubHomeVariants(text: string, homeDir: string): string {
  let out = text;
  if (homeDir.length > 1) {
    const normalized = homeDir.replace(/[\\/]+$/u, "");
    if (normalized.length > 1) {
      out = replaceLiteral(out, `file://${normalized}`, "file://~");
      out = replaceLiteral(out, normalized, "~");
      const backslashVariant = normalized.replaceAll("/", "\\");
      if (backslashVariant !== normalized) {
        out = replaceLiteral(out, backslashVariant, "~");
      }
    }
  }
  for (const pattern of GENERIC_HOME_PATTERNS) {
    out = out.replace(pattern, (match) =>
      match.startsWith("file://") ? "file://~" : "~",
    );
  }
  return out;
}

function scrubTokenWord(
  text: string,
  rawToken: string,
  replacement: string,
  minLength = 4,
): string {
  const trimmed = rawToken.trim();
  if (trimmed.length < minLength) return text;
  const lower = trimmed.toLowerCase();
  if (lower === "localhost" || lower === "127.0.0.1") return text;
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_-])${escapeRegExp(trimmed)}(?![A-Za-z0-9_-])`,
    "giu",
  );
  return text.replace(pattern, replacement);
}

function extractHostFromTarget(target: string): string | null {
  const stripped = target.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "");
  const atIdx = stripped.lastIndexOf("@");
  if (atIdx < 0) return null;
  const hostPart = stripped.slice(atIdx + 1).split("/")[0] ?? "";
  const withoutPort = hostPart.startsWith("[")
    ? hostPart
    : (hostPart.split(":")[0] ?? "");
  const trimmed = withoutPort.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function scrubShortAddressPrefix(
  text: string,
  rawName: string,
  replacement: string,
): string {
  const trimmed = rawName.trim();
  if (trimmed.length === 0 || trimmed.length >= 3) return text;
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_./-])${escapeRegExp(trimmed)}(?=/t[0-9A-Za-z._:-]+)`,
    "gu",
  );
  return text.replace(pattern, replacement);
}

function scrubLocalHostShortName(text: string, hostName: string): string {
  const trimmed = hostName.trim();
  if (!trimmed.toLowerCase().endsWith(".local")) return text;
  const shortHost = trimmed.slice(0, -".local".length);
  return scrubTokenWord(text, shortHost, "m1");
}

function scrubMachineNames(text: string, context: SanitizerContext): string {
  let out = scrubTokenWord(text, context.hostName, "m1");
  out = scrubLocalHostShortName(out, context.hostName);
  const remotes = context.remoteMachines;
  if (remotes === undefined || remotes.length === 0) {
    return out;
  }
  const pairs: { readonly literal: string; readonly code: string }[] = [];
  for (const entry of remotes) {
    const candidates = [
      entry.target,
      entry.host,
      entry.name,
      extractHostFromTarget(entry.target) ?? "",
    ];
    for (const candidate of candidates) {
      const trimmed = candidate.trim();
      if (trimmed.length >= 3) {
        pairs.push({ literal: trimmed, code: entry.machineCode });
      }
    }
    out = scrubShortAddressPrefix(out, entry.name, entry.machineCode);
  }
  pairs.sort((a, b) => b.literal.length - a.literal.length);
  for (const pair of pairs) {
    out = scrubTokenWord(out, pair.literal, pair.code, 3);
  }
  return out;
}

function scrubSecrets(text: string, extraSecrets?: readonly string[]): string {
  let out = text;
  if (out.includes("-----BEGIN ") && out.includes(" PRIVATE KEY-----")) {
    return "[redacted-private-key]";
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, g1?: string, g2?: string, g3?: string) => {
      if (g1 !== undefined && g3 !== undefined) return `${g1}[redacted]${g3}`;
      if (g1 !== undefined && g2 !== undefined) return `${g1}[redacted]`;
      return match.toLowerCase().startsWith("bearer ")
        ? "Bearer [redacted]"
        : "[redacted]";
    });
  }
  if (extraSecrets !== undefined) {
    for (const secret of extraSecrets) {
      if (secret.length >= 8) out = replaceLiteral(out, secret, "[redacted]");
    }
  }
  return out;
}

export function stripAnsiAndFormatChars(raw: string): string {
  return raw.replace(ANSI_CSI_PATTERN, "").replace(FORMAT_CHAR_PATTERN, "");
}

export function sanitizeLogString(
  raw: string,
  context: SanitizerContext,
): string {
  let out = stripAnsiAndFormatChars(raw);
  out = scrubSecrets(out, context.extraSecrets);
  out = redactTailscaleDomains(out);
  out = scrubHomeVariants(out, context.homeDir);
  out = scrubMachineNames(out, context);
  if (out.length > MAX_FIELD_STRING_LEN) {
    return `${out.slice(0, 480)} ...[truncated]... ${out.slice(-480)}`;
  }
  return out;
}

function sanitizeErrorObject(
  err: Error,
  context: SanitizerContext,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: sanitizeLogString(err.name, context),
    message: sanitizeLogString(err.message, context),
  };
  if ("code" in err && (typeof err.code === "string" || typeof err.code === "number")) {
    out["code"] =
      typeof err.code === "string" ? sanitizeLogString(err.code, context) : err.code;
  }
  if (err.stack !== undefined) {
    out["stack"] = sanitizeLogString(err.stack, context);
  }
  if (depth < 2 && err.cause instanceof Error) {
    out["cause"] = sanitizeErrorObject(err.cause, context, depth + 1);
  }
  return out;
}

function sanitizeValue(
  value: unknown,
  context: SanitizerContext,
  depth: number,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeLogString(value, context);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) return sanitizeErrorObject(value, context, depth);
  if (depth >= MAX_OBJECT_DEPTH) return "[max-depth]";
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, context, depth + 1));
  }
  if (typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      clean[key] = OMITTED_LOG_KEYS.has(key.toLowerCase())
        ? "[omitted]"
        : sanitizeValue(item, context, depth + 1);
    }
    return clean;
  }
  return "[unsupported]";
}

export function createDefaultSanitizerContext(
  overrides?: Partial<SanitizerContext>,
): SanitizerContext {
  return {
    homeDir: overrides?.homeDir ?? homedir(),
    hostName: overrides?.hostName ?? hostname(),
    ...(overrides?.extraSecrets !== undefined ? { extraSecrets: overrides.extraSecrets } : {}),
    ...(overrides?.remoteMachines !== undefined ? { remoteMachines: overrides.remoteMachines } : {}),
  };
}

export function sanitizeLogFields(
  fields: Readonly<Record<string, unknown>>,
  context: SanitizerContext,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    clean[key] = OMITTED_LOG_KEYS.has(key.toLowerCase())
      ? "[omitted]"
      : sanitizeValue(value, context, 0);
  }
  return clean;
}
