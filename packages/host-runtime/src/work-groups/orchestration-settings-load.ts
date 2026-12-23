import { readFileSync } from "node:fs";
import { join } from "node:path";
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

/** Text of the override file, `null` when there is none. */
export function readOverrideText(options: OrchestrationSettingsOptions): string | null {
  try {
    return readFileSync(overrideFilePath(options), "utf8");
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
