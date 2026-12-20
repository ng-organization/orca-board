export const SAFE_OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const CONTROL_OR_FORMAT_CHAR_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const FILE_URI_HOME_PATH_PATTERN =
  /file:\/\/[^/\s"'`<>)}\],;]*\/+(?:(?:home|Users)\/+[^/\s"'`<>)}\],;]+|root(?:\/|[\s"'`<>)}\],;]|$)|[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`<>)}\],;]+)/iu;
const POSIX_HOME_PATH_PATTERN =
  /(?:^|[^A-Za-z0-9_.~/-])\/+(?:(?:home|Users)\/+[^/\s"'`<>)}\],;]+(?:\/|[\s"'`<>)}\],;]|$)|root(?:\/|[\s"'`<>)}\],;]|$))/u;
const WINDOWS_HOME_PATH_PATTERN =
  /(?:^|[^A-Za-z0-9_.~\\/-])[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`<>)}\],;]+/iu;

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
