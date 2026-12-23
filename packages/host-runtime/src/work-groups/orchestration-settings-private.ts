import { isPlainObject } from "../config/orchestration-merge.ts";
import type { SettingPath } from "./orchestration-settings-types.ts";

const HIDDEN = "[hidden]";
/** Account references, wrapper commands and their arguments: everything but the alias may be private. */
const PRIVATE_SECTION = "account_bindings";
const EMAIL = /[^\s"'=<>]+@[^\s"'<>]+\.[^\s"'<>]+/gu;
const ABSOLUTE_PATH = /(?<![^\s"'=:,[(])(?:~?\/[^\s/"']|[A-Za-z]:\\)[^\s"']*/gu;

/** Error text safe to show: only the first line (TOML syntax errors quote the file below it), without emails and local paths. */
export function publicText(text: string): string {
  return (text.split("\n", 1)[0] ?? "").replaceAll(EMAIL, HIDDEN).replaceAll(ABSOLUTE_PATH, HIDDEN);
}

function hidePrivateText(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll(EMAIL, HIDDEN).replaceAll(ABSOLUTE_PATH, HIDDEN);
  if (Array.isArray(value)) return value.map(hidePrivateText);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, hidePrivateText(inner)]));
}

/** A setting's value as it may appear in results and in the change history. */
export function publicValue(path: SettingPath, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  return path[0] === PRIVATE_SECTION ? HIDDEN : hidePrivateText(value);
}
