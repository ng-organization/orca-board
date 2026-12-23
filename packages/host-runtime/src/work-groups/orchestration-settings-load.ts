import { isUtf8 } from "node:buffer";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ORCHESTRATION_OVERRIDE_FILE_NAME,
  OrchestrationConfigError,
  loadOrchestrationConfigWithOrigins,
  type OrchestrationConfigIssue,
} from "../config/orchestration-config.ts";
import { loadPrivacyFilter } from "./orchestration-settings-private.ts";
import type { OrchestrationSettingsOptions, OverrideFileInvalid } from "./orchestration-settings-types.ts";

export type SettingsLoad =
  | ({ readonly ok: true } & Awaited<ReturnType<typeof loadOrchestrationConfigWithOrigins>>)
  | { readonly ok: false; readonly issues: readonly OrchestrationConfigIssue[] };

export function overrideFilePath({ configDir }: Pick<OrchestrationSettingsOptions, "configDir">): string {
  return join(configDir, ORCHESTRATION_OVERRIDE_FILE_NAME);
}

export function errorCodeOf(err: unknown): string | null {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : null;
}

/** The file to replace: for a symbolic link the one it leads to, so that the link itself stays. */
export function realOverrideFilePath(options: OrchestrationSettingsOptions): string {
  const path = overrideFilePath(options);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() !== true) return path;
  try {
    return realpathSync(path);
  } catch (err: unknown) {
    if (errorCodeOf(err) !== "ENOENT") throw err;
    return resolve(dirname(path), readlinkSync(path));
  }
}

function readOverrideBytes(options: OrchestrationSettingsOptions): Buffer | null {
  try {
    return readFileSync(overrideFilePath(options));
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code === "ENOENT") return null;
    if (code === null) throw err;
    throw new OrchestrationConfigError([{
      source: ORCHESTRATION_OVERRIDE_FILE_NAME, line: null, path: "",
      message: `Cannot read ${ORCHESTRATION_OVERRIDE_FILE_NAME} (${code})`,
      hint: "Make sure it is a regular file that the current user can read.",
    }]);
  }
}

/** Text of the override file as startup reads it, `null` when there is none. */
export function readOverrideText(options: OrchestrationSettingsOptions): string | null {
  return readOverrideBytes(options)?.toString("utf8") ?? null;
}

/** Refuses bytes that are not UTF-8: decoding replaces them, so neither the new file nor the backup could keep them. */
export function readOverrideForEdit(options: OrchestrationSettingsOptions): string | null {
  const bytes = readOverrideBytes(options);
  if (bytes === null || isUtf8(bytes)) return bytes?.toString("utf8") ?? null;
  let [line, start] = [1, 0];
  for (let end = bytes.indexOf(0x0a); end >= 0 && isUtf8(bytes.subarray(start, end)); end = bytes.indexOf(0x0a, start)) {
    [line, start] = [line + 1, end + 1];
  }
  throw new OrchestrationConfigError([{
    source: ORCHESTRATION_OVERRIDE_FILE_NAME, line, path: "",
    message: "The file is not valid UTF-8, so rewriting it would lose text",
    hint: "Save the file as UTF-8, then try again.",
  }]);
}

/** Runs the startup loader on override text; what startup would refuse comes back as issues. */
export async function loadSettings(options: OrchestrationSettingsOptions, overrideText: string | null): Promise<SettingsLoad> {
  try {
    const loaded = await loadOrchestrationConfigWithOrigins({
      ...options, ...(overrideText !== null ? { localOverrideToml: overrideText } : {}),
    });
    return { ok: true, ...loaded };
  } catch (err: unknown) {
    if (err instanceof OrchestrationConfigError) return { ok: false, issues: err.issues };
    throw err;
  }
}

/** The loader labels lines of the default table with another source: those mean nothing in the override file. */
export async function overrideFileInvalid(issues: readonly OrchestrationConfigIssue[]): Promise<OverrideFileInvalid> {
  const hidePrivate = await loadPrivacyFilter();
  return {
    ok: false, code: "OVERRIDE_FILE_INVALID",
    issues: issues.map((issue) => ({
      ...hidePrivate.issue(issue), line: issue.source === ORCHESTRATION_OVERRIDE_FILE_NAME ? issue.line : null,
    })),
  };
}
