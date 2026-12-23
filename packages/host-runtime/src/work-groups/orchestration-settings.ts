/**
 * Reading and editing the orchestration settings (ADR 0033 section 6). The settings page and the commands both go through these
 * two functions, and they work without a running server. Every check is the startup loader's own.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { OrchestrationConfigError } from "../config/orchestration-config.ts";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";
import { overrideFileInvalid, readOverrideForEdit, realOverrideFilePath } from "./orchestration-settings-load.ts";
import { acquireSettingsLock } from "./orchestration-settings-lock.ts";
import { planSettingsEdit } from "./orchestration-settings-plan.ts";
import { attempt, runWriteStep, writeFailureOf, writeSettingsEdit } from "./orchestration-settings-write.ts";
import type { EditOrchestrationSettingsOptions, OrchestrationSettingsEditResult } from "./orchestration-settings-types.ts";

export { readOrchestrationSettings } from "./orchestration-settings-read.ts";
export type {
  EditOrchestrationSettingsOptions,
  OrchestrationSettingChange,
  OrchestrationSettingsEditResult,
  OrchestrationSettingsFileActions,
  OrchestrationSettingsOptions,
  OrchestrationSettingsReadResult,
} from "./orchestration-settings-types.ts";

/** Reads the file only now, inside the lock, so an edit made while waiting is kept. */
async function editWhileLocked(options: EditOrchestrationSettingsOptions): Promise<OrchestrationSettingsEditResult> {
  const original = readOverrideForEdit(options);
  const plan = await planSettingsEdit(options, original);
  if (!plan.ok) return plan;
  if (plan.changes.length === 0) return { ok: true, version: plan.version, changes: [], backupFile: null, backupPathLocalOnly: null };
  return writeSettingsEdit(options, original, plan);
}

export async function editOrchestrationSettings(options: EditOrchestrationSettingsOptions): Promise<OrchestrationSettingsEditResult> {
  const { configDir, stateDir, waitForLock } = options;
  try {
    const realFile = realOverrideFilePath(options);
    assertNotOwnerCopyInIsolatedRun({ dirs: [configDir, stateDir, dirname(realFile)], files: [realFile] });
    const release = await runWriteStep("write", () => {
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      return acquireSettingsLock(configDir, waitForLock);
    });
    if (release === null) return { ok: false, code: "LOCK_BUSY" };
    try {
      return await editWhileLocked(options);
    } finally {
      // The result stands: a lock that cannot be removed is taken over once this process is gone.
      attempt(release);
    }
  } catch (err: unknown) {
    if (err instanceof OrchestrationConfigError) return overrideFileInvalid(err.issues);
    const failure = writeFailureOf(err);
    if (failure === null) throw err;
    return failure;
  }
}
