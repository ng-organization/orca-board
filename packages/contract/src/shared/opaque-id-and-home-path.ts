export const SAFE_OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const CONTROL_OR_FORMAT_CHAR_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const HOME_STOP_CHARS = "\\s\"'`<>)}\\]\\x2c;:";
export const DOT_START_GUARD =
  "(?=\\.)(?<!\\.)(?<!(?<![A-Za-z0-9_.])\\.{1,2}[\\\\/]+)";
const REL_DOTS_POSIX = `${DOT_START_GUARD}(?:\\.\\/+)*\\.\\.\\/+(?:\\.{1,2}\\/+)*`;
const REL_DOTS_WIN = `${DOT_START_GUARD}(?=(?:\\.{1,2}\\/+)*(?:\\.{1,2}\\/*\\\\|(?:home|Users)[./]*\\\\))(?:\\.[\\\\/]+)*\\.\\.[\\\\/]+(?:\\.{1,2}[\\\\/]+)*`;
const POSIX_ACCOUNT =
  `(?!(?:\\.\\.?|~)(?:\\/|[${HOME_STOP_CHARS}]|$))[^/${HOME_STOP_CHARS}]+`;
const WIN_ACCOUNT =
  `(?!(?:\\.\\.?|~)(?:[\\\\/]|[${HOME_STOP_CHARS}]|$))[^\\\\/${HOME_STOP_CHARS}]+`;
const POSIX_HOME_ABS_TARGET =
  `(?:(?:home|Users)\\/+(?:\\.\\/+)*${POSIX_ACCOUNT}|root(?=\\/|[${HOME_STOP_CHARS}]|$))`;
const POSIX_HOME_REL_TARGET =
  `(?:(?:home|Users)\\/+(?:\\.\\/+)*${POSIX_ACCOUNT}(?=\\/)|root(?=\\/))`;
const WIN_HOME_REL_TARGET =
  `(?:(?:home|Users)[\\\\/]+(?:\\.[\\\\/]+)*${WIN_ACCOUNT}(?=[\\\\/])|root(?=[\\\\/]))`;

export const FILE_URI_HOME_PATH_SOURCE =
  `file:\\/\\/[^/\\s"'\\x60<>)}\\],;]*\\/+(?:(?:home|Users)\\/+(?:\\.\\/+)*${POSIX_ACCOUNT}|root(?=\\/|[${HOME_STOP_CHARS}]|$)|[A-Za-z]:[\\\\/]+Users[\\\\/]+(?:\\.[\\\\/]+)*${WIN_ACCOUNT})`;
export const POSIX_HOME_PATH_SOURCE =
  `(^|[^A-Za-z0-9_.~/-])\\/+${POSIX_HOME_ABS_TARGET}|${REL_DOTS_POSIX}${POSIX_HOME_REL_TARGET}|${REL_DOTS_WIN}${WIN_HOME_REL_TARGET}`;
export const WINDOWS_HOME_PATH_SOURCE =
  `(^|[^A-Za-z0-9_.~\\\\/-])[A-Za-z]:[\\\\/]+Users[\\\\/]+(?:\\.[\\\\/]+)*${WIN_ACCOUNT}`;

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
  const segments = normalized.split(/[\\/]+/u).filter((part) => part.length > 0);
  if (segments.length < 2) {
    return null;
  }
  const dashed = normalized.replace(/[\\/]+/gu, "-");
  return new RegExp(
    `(?<![A-Za-z0-9_.-])${escapeRegexLiteral(dashed)}(?![A-Za-z0-9_])`,
    "giu",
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
