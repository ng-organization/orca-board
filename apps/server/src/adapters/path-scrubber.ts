import { basename } from "node:path";
import {
  DOT_START_GUARD,
  ExecutableNameSchema,
  FILE_URI_HOME_PATH_SOURCE,
  POSIX_HOME_PATH_SOURCE,
  SanitizedFilePathSchema,
  SanitizedTerminalTitleSchema,
  WINDOWS_HOME_PATH_SOURCE,
  buildDashedOwnHomePattern,
  hasUnscrubbedHomePath,
  type ExecutableName,
  type SanitizedFilePath,
  type SanitizedTerminalTitle,
} from "@orca-board/contract";

const ANSI_CSI_GLOBAL = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "gu");
const CONTROL_AND_FORMAT_GLOBAL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const FILE_URI_HOME_GLOBAL = new RegExp(FILE_URI_HOME_PATH_SOURCE, "giu");
const POSIX_HOME_GLOBAL = new RegExp(POSIX_HOME_PATH_SOURCE, "gu");
const WINDOWS_HOME_GLOBAL = new RegExp(WINDOWS_HOME_PATH_SOURCE, "giu");

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function scrubExplicitHomeDir(text: string, homeDir: string | undefined): string {
  if (homeDir === undefined) {
    return text;
  }
  const normalized = homeDir.trim().replace(/[\\/]+$/u, "");
  if (normalized.length <= 1) {
    return text;
  }
  const hasDrivePrefix = /^[A-Za-z]:/u.test(normalized);
  const strippedRoot = normalized.replace(/^(?:[A-Za-z]:)?[\\/]+/u, "");
  const segments = strippedRoot.split(/[\\/]+/u).filter((part) => part.length > 0);
  if (segments.length === 0) {
    return text;
  }
  const rootPrefix = hasDrivePrefix
    ? "(?:(?<![A-Za-z0-9_])[A-Za-z]:)?(?<!file:(?=\\/{3}))(?<![\\\\/])[\\\\/]+"
    : "(?:(?<=file:\\/\\/)|(?<!file:(?=\\/{3}))(?<![\\\\/]))[\\\\/]+";
  const body = segments.map(escapeRegexLiteral).join("[\\\\/]+(?:\\.[\\\\/]+)*");
  const flags = segments.length === 1 ? "gu" : "giu";
  const pattern = new RegExp(
    `(?:${DOT_START_GUARD}(?:\\.{1,2}[\\\\/]+)+|${rootPrefix})${body}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
    flags,
  );
  let out = text.replace(pattern, "~");
  const dashedPattern = buildDashedOwnHomePattern(normalized);
  if (dashedPattern !== null) {
    out = out.replace(dashedPattern, "~");
  }
  return out;
}

/**
 * Scrubs OS home directory prefixes (`/home/<user>`, `/Users/<user>`, `/root`,
 * `C:\Users\<user>`, `file://` home URIs, and an optional explicit `homeDir`)
 * from any string destined for conversation blocks, diffs, titles, or outputs.
 */
export function scrubHomePaths(text: string, homeDir?: string): string {
  let out = scrubExplicitHomeDir(text, homeDir);
  out = out.replace(FILE_URI_HOME_GLOBAL, "~");
  out = out.replace(POSIX_HOME_GLOBAL, "$1~");
  out = out.replace(WINDOWS_HOME_GLOBAL, "$1~");
  return out;
}

function stripControlChars(text: string): string {
  return text
    .replace(ANSI_CSI_GLOBAL, "")
    .replace(CONTROL_AND_FORMAT_GLOBAL, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function sanitizeFilePath(
  rawPath: string,
  homeDir?: string,
): SanitizedFilePath | null {
  const scrubbed = stripControlChars(scrubHomePaths(rawPath, homeDir));
  if (scrubbed.length === 0 || hasUnscrubbedHomePath(scrubbed)) {
    return null;
  }
  const clipped = scrubbed.length > 500 ? scrubbed.slice(0, 500).trim() : scrubbed;
  const parsed = SanitizedFilePathSchema.safeParse(clipped);
  return parsed.success ? parsed.data : null;
}

export function sanitizeTerminalTitle(
  rawTitle: string,
  homeDir?: string,
): SanitizedTerminalTitle | null {
  const scrubbed = stripControlChars(scrubHomePaths(rawTitle, homeDir));
  if (scrubbed.length === 0 || hasUnscrubbedHomePath(scrubbed)) {
    return null;
  }
  const clipped = scrubbed.length > 500 ? scrubbed.slice(0, 500).trim() : scrubbed;
  const parsed = SanitizedTerminalTitleSchema.safeParse(clipped);
  return parsed.success ? parsed.data : null;
}

export function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  const last = value.charCodeAt(maxUnits - 1);
  const next = value.charCodeAt(maxUnits);
  const cut =
    last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
      ? maxUnits - 1
      : maxUnits;
  return value.slice(0, cut);
}

export function sanitizeExecutableName(rawCommand: string | null | undefined): ExecutableName | null {
  if (rawCommand === null || rawCommand === undefined) {
    return null;
  }
  const trimmed = rawCommand.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const withoutLoginDash = trimmed.startsWith("-") ? trimmed.slice(1) : trimmed;
  const firstToken = withoutLoginDash.split(/\s+/u)[0] ?? "";
  const base = basename(firstToken.replaceAll("\\", "/")).slice(0, 120);
  const parsed = ExecutableNameSchema.safeParse(base);
  return parsed.success ? parsed.data : null;
}
