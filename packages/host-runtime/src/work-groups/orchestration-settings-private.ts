import { isPlainObject } from "../config/orchestration-merge.ts";
import { isSameValue } from "./orchestration-settings-tree.ts";
import type { AppliedSettingChange, OrchestrationSetting, SettingPath } from "./orchestration-settings-types.ts";

const HIDDEN = "[hidden]";
/** Account references, wrapper commands and their arguments: everything but the alias may be private. */
const PRIVATE_SECTION = "account_bindings";
const EMAIL = /[^\s"'=<>]+@[^\s"'<>]+\.[^\s"'<>]+/gu;
const ABSOLUTE_PATH = /(?<![^\s"'=:,[(])(?:~?\/[^\s/"']|[A-Za-z]:\\)[^\s"']*/gu;

interface IssueText {
  readonly path: string;
  readonly message: string;
  readonly hint: string;
}

/** Hides emails, local paths and recognizable secrets in everything that goes to callers or into the change history. */
export interface SettingsPrivacyFilter {
  readonly text: (text: string) => string;
  readonly path: (path: SettingPath) => SettingPath;
  /** Marks the setting when anything in it had to be hidden. */
  readonly setting: (setting: OrchestrationSetting) => OrchestrationSetting;
  readonly change: (change: AppliedSettingChange) => AppliedSettingChange;
  /**
   * Only the first line of a message is kept: TOML syntax errors quote the file below it. An issue path is one text joined with
   * dots, so an email in it cannot be told apart from the segments before it and hides those as well.
   */
  readonly issue: (issue: IssueText) => IssueText;
}

/** Async because this package loads the contract package only when needed. */
export async function loadPrivacyFilter(): Promise<SettingsPrivacyFilter> {
  const { hasSensitiveTextLeak } = await import("@orca-board/contract");
  const hideText = (text: string): string => {
    const shown = text.replaceAll(EMAIL, HIDDEN).replaceAll(ABSOLUTE_PATH, HIDDEN);
    return hasSensitiveTextLeak(shown) ? HIDDEN : shown;
  };
  const hideValue = (value: unknown): unknown => {
    if (typeof value === "string") return hideText(value);
    if (Array.isArray(value)) return value.map(hideValue);
    if (!isPlainObject(value)) return value ?? null;
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [hideText(key), hideValue(inner)]));
  };
  const hidePath = (path: SettingPath): SettingPath => path.map(hideText);
  return {
    text: hideText,
    path: hidePath,
    setting: (setting) => {
      const { path, value, defaultValue } = setting;
      const shown = { path: hidePath(path), value: hideValue(value), defaultValue: hideValue(defaultValue) };
      return { ...setting, ...shown, ...(isSameValue(shown, { path, value, defaultValue }) ? {} : { hasHiddenContent: true }) };
    },
    change: ({ path, from, to }) => {
      const show = (value: unknown): unknown => (path[0] === PRIVATE_SECTION && (value ?? null) !== null ? HIDDEN : hideValue(value));
      return { path: hidePath(path), from: show(from), to: show(to) };
    },
    issue: ({ path, message, hint }) => ({
      path: hideText(path), message: hideText(message.split("\n", 1)[0] ?? ""), hint: hideText(hint),
    }),
  };
}
