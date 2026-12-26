export const SAFE_OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const CONTROL_OR_FORMAT_CHAR_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const HOME_STOP_CHARS = "\\s\"'`<>)}\\]\\x2c;:";
const POSIX_HOME_TARGET =
  `(?:(?:home|Users)\\/+[^/${HOME_STOP_CHARS}]+|root(?=\\/|[${HOME_STOP_CHARS}]|$))`;

export const FILE_URI_HOME_PATH_SOURCE =
  `file:\\/\\/[^/${HOME_STOP_CHARS}]*\\/+(?:(?:home|Users)\\/+[^/${HOME_STOP_CHARS}]+|root(?=\\/|[${HOME_STOP_CHARS}]|$)|[A-Za-z]:[\\\\/]+Users[\\\\/]+[^\\\\/${HOME_STOP_CHARS}]+)`;
export const POSIX_HOME_PATH_SOURCE =
  `(^|[^A-Za-z0-9_.~/-])(?:\\/+|(?:\\.{1,2}\\/+)+)${POSIX_HOME_TARGET}|(?<=\\/)(?:\\.{1,2}\\/+)+${POSIX_HOME_TARGET}`;
export const WINDOWS_HOME_PATH_SOURCE =
  `(^|[^A-Za-z0-9_.~\\\\/-])[A-Za-z]:[\\\\/]+Users[\\\\/]+[^\\\\/${HOME_STOP_CHARS}]+`;

const FILE_URI_HOME_PATH_PATTERN = new RegExp(FILE_URI_HOME_PATH_SOURCE, "iu");
const POSIX_HOME_PATH_PATTERN = new RegExp(POSIX_HOME_PATH_SOURCE, "u");
const WINDOWS_HOME_PATH_PATTERN = new RegExp(WINDOWS_HOME_PATH_SOURCE, "iu");

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function buildDashedOwnHomePattern(homeDir: string | undefined): RegExp | null {
  if (homeDir === undefined) {
    return null;
  }
  const normalized = homeDir.trim().replace(/[\\/]+$/u, "");
  if (normalized.length <= 1 || /^(?:\/+|\\+)root$/iu.test(normalized)) {
    return null;
  }
  const dashed = normalized.replace(/[\\/]+/gu, "-");
  if (dashed.split("-").filter((part) => part.length > 0).length < 2) {
    return null;
  }
  return new RegExp(
    `(?<![A-Za-z0-9_.-])${escapeRegexLiteral(dashed)}(?=[-/\\\\\\s"'\\x60]|$)`,
    "gu",
  );
}

export function hasControlOrFormatChars(value: string): boolean {
  return CONTROL_OR_FORMAT_CHAR_PATTERN.test(value);
}

export function hasUnscrubbedHomePath(value: string): boolean {
  return (
    FILE_URI_HOME_PATH_PATTERN.test(value) ||
    POSIX_HOME_PATH_PATTERN.test(value) ||
    WINDOWS_HOME_PATH_PATTERN.test(value)
  );
}

export function isSafeOpaqueIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 128 &&
    SAFE_OPAQUE_ID_PATTERN.test(value) &&
    !value.includes("..") &&
    !hasControlOrFormatChars(value)
  );
}
