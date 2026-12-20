import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { isExecutableRegularFile } from "../files/atomic-fs.ts";
import {
  CLAUDE_SESSION_QUOTA_DIR_NAME,
  CLAUDE_STATUSLINE_STATE_FILE_NAME,
  type ResolvedInstallPaths,
  type ResolvedRuntimePaths,
} from "../paths/data-locations.ts";
import { assertNotOwnerCopyInIsolatedRun, canonicalizePath } from "../paths/owner-copy.ts";
import { readClaudeStatuslineState, type ClaudeStatuslineState } from "./lifecycle.ts";
import {
  isManagedStatuslineCommand,
  readExistingCommandStatusLine,
  readSettingsSnapshot,
  resolveSettingsTargetPath,
  updateSettingsJsonWithHashRetry,
  type SettingsJsonObject,
} from "./settings-file.ts";
import {
  parseClaudeStatuslineWrapper,
  resolveEffectiveStatuslineStateDir,
  resolveManagedStatuslineTargetPaths,
  type ParsedClaudeStatuslineWrapper,
} from "./wrapper-script.ts";

export type UninstallStatuslineOutcome =
  | { readonly kind: "not_installed"; readonly wrapperKept: false }
  | { readonly kind: "restored"; readonly wrapperKept: false }
  | { readonly kind: "skipped_user_modified"; readonly wrapperKept: false }
  | {
      readonly kind: "restore_failed";
      readonly wrapperKept: true;
      readonly code: "state_missing" | "invalid_json" | "read_only" | "unreadable" | "conflict" | "unsupported_statusline";
      readonly detail?: string;
    };

function removeStatuslineArtifacts(wrapperFile: string, stateFile: string, quotaDir: string): void {
  assertNotOwnerCopyInIsolatedRun({
    files: [canonicalizePath(wrapperFile), wrapperFile, canonicalizePath(stateFile), stateFile],
    dirs: [canonicalizePath(quotaDir), quotaDir],
  });
  rmSync(wrapperFile, { force: true });
  rmSync(stateFile, { force: true });
  rmSync(quotaDir, { recursive: true, force: true });
}

async function restoreSettingsFromState(
  targetSettings: string,
  state: ClaudeStatuslineState,
): Promise<UninstallStatuslineOutcome | "ok_restored" | "ok_skipped"> {
  const tracker = { didRestore: false };
  const updateRes = await updateSettingsJsonWithHashRetry(targetSettings, (current) => {
    const info = readExistingCommandStatusLine(current);
    if (
      info.kind !== "command" ||
      !isManagedStatuslineCommand(info.command, state.managedCommand, state.wrapperPath)
    ) {
      tracker.didRestore = false;
      return { kind: "skip" };
    }
    tracker.didRestore = true;
    const nextValue: SettingsJsonObject = { ...current };
    if (state.previousStatusLine === null) Reflect.deleteProperty(nextValue, "statusLine");
    else nextValue["statusLine"] = state.previousStatusLine;
    return { kind: "write", nextValue };
  });
  if (!updateRes.ok) {
    return { kind: "restore_failed", wrapperKept: true, code: updateRes.reason, detail: updateRes.detail };
  }
  return tracker.didRestore ? "ok_restored" : "ok_skipped";
}

export async function uninstallClaudeStatusline(options: {
  readonly installPaths: ResolvedInstallPaths;
  readonly runtimePaths: ResolvedRuntimePaths;
  readonly serviceStateDir?: string | null;
}): Promise<UninstallStatuslineOutcome> {
  const wrapperFile = options.installPaths.claudeStatuslineWrapperFile;
  const effectiveStateDir = resolveEffectiveStatuslineStateDir({
    wrapperFile,
    serviceStateDir: options.serviceStateDir ?? null,
    runtimeStateDir: options.runtimePaths.stateDir,
  });
  const stateFile = join(effectiveStateDir, CLAUDE_STATUSLINE_STATE_FILE_NAME);
  const quotaDir = join(effectiveStateDir, CLAUDE_SESSION_QUOTA_DIR_NAME);
  if (!existsSync(wrapperFile) && !existsSync(stateFile)) {
    return { kind: "not_installed", wrapperKept: false };
  }
  const state = await readClaudeStatuslineState(stateFile);
  if (state === null) return { kind: "restore_failed", wrapperKept: true, code: "state_missing" };
  const targetSettings = existsSync(state.resolvedSettingsPath) ? state.resolvedSettingsPath : state.settingsPath;
  const readRes = await readSettingsSnapshot(targetSettings);
  if (!readRes.ok) {
    return { kind: "restore_failed", wrapperKept: true, code: readRes.reason, detail: readRes.detail };
  }
  const initialStatus = readRes.snapshot.exists ? readExistingCommandStatusLine(readRes.snapshot.value) : null;
  const stillManaged =
    initialStatus?.kind === "command" &&
    isManagedStatuslineCommand(initialStatus.command, state.managedCommand, state.wrapperPath);
  if (!stillManaged) {
    removeStatuslineArtifacts(wrapperFile, stateFile, quotaDir);
    return { kind: "skipped_user_modified", wrapperKept: false };
  }
  const res = await restoreSettingsFromState(targetSettings, state);
  if (res !== "ok_restored" && res !== "ok_skipped") return res;
  removeStatuslineArtifacts(wrapperFile, stateFile, quotaDir);
  return res === "ok_restored"
    ? { kind: "restored", wrapperKept: false }
    : { kind: "skipped_user_modified", wrapperKept: false };
}

export type StatuslineDoctorCode =
  | "wrapper_ok"
  | "wrapper_mode_insecure"
  | "wrapper_missing_or_unreadable"
  | "targets_ok"
  | "targets_missing"
  | "state_dir_ok"
  | "state_dir_mismatch"
  | "state_file_ok"
  | "state_file_missing_or_invalid"
  | "settings_ok"
  | "settings_not_managed";

export interface StatuslineDoctorCheck {
  readonly id: string;
  readonly status: "pass" | "warn";
  readonly code: StatuslineDoctorCode;
}

function inspectWrapperFile(wrapperFile: string): {
  readonly check: StatuslineDoctorCheck;
  readonly parsed: ParsedClaudeStatuslineWrapper | null;
} {
  if (!existsSync(wrapperFile)) {
    return {
      check: { id: "claude_statusline_wrapper", status: "warn", code: "wrapper_missing_or_unreadable" },
      parsed: null,
    };
  }
  try {
    const mode = statSync(wrapperFile).mode & 0o777;
    return {
      check: {
        id: "claude_statusline_wrapper",
        status: mode === 0o700 ? "pass" : "warn",
        code: mode === 0o700 ? "wrapper_ok" : "wrapper_mode_insecure",
      },
      parsed: parseClaudeStatuslineWrapper(readFileSync(wrapperFile, "utf8")),
    };
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) {
      const code = err.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") {
        return {
          check: { id: "claude_statusline_wrapper", status: "warn", code: "wrapper_missing_or_unreadable" },
          parsed: null,
        };
      }
    }
    throw err;
  }
}

async function isSettingsStillManaged(state: ClaudeStatuslineState | null): Promise<boolean> {
  if (state === null) return false;
  const preferred = existsSync(state.resolvedSettingsPath) ? state.resolvedSettingsPath : state.settingsPath;
  const target = resolveSettingsTargetPath(preferred);
  if (!target.exists) return false;
  const readRes = await readSettingsSnapshot(target.targetPath);
  if (!readRes.ok) return false;
  const info = readExistingCommandStatusLine(readRes.snapshot.value);
  return info.kind === "command" && isManagedStatuslineCommand(info.command, state.managedCommand, state.wrapperPath);
}

/**
 * Pure diagnostic check of Claude Code statusline wrapper lifecycle.
 * NEVER returns previousStatusLine.command or any absolute local filesystem path.
 */
export async function diagnoseClaudeStatusline(options: {
  readonly installPaths: ResolvedInstallPaths;
  readonly runtimePaths: ResolvedRuntimePaths;
  readonly serviceStateDir?: string | null;
}): Promise<readonly StatuslineDoctorCheck[]> {
  const wrapperFile = options.installPaths.claudeStatuslineWrapperFile;
  const effectiveStateDir = resolveEffectiveStatuslineStateDir({
    wrapperFile,
    serviceStateDir: options.serviceStateDir ?? null,
    runtimeStateDir: options.runtimePaths.stateDir,
  });
  const stateFile = join(effectiveStateDir, CLAUDE_STATUSLINE_STATE_FILE_NAME);
  if (!existsSync(wrapperFile) && !existsSync(stateFile)) return [];

  const wrapper = inspectWrapperFile(wrapperFile);
  const expectedTargets = resolveManagedStatuslineTargetPaths(options.installPaths.installRoot);
  const targetsOk =
    isExecutableRegularFile(wrapper.parsed?.nodeBin ?? expectedTargets.nodeBin) &&
    existsSync(wrapper.parsed?.bridgeEntry ?? expectedTargets.bridgeEntry);

  const serviceDir = options.serviceStateDir?.trim();
  const expectedDir = serviceDir !== undefined && serviceDir.length > 0 ? serviceDir : options.runtimePaths.stateDir;
  const embeddedDir = wrapper.parsed?.stateDir ?? null;
  const stateDirOk = embeddedDir !== null && resolve(embeddedDir) === resolve(expectedDir);

  const state = await readClaudeStatuslineState(stateFile);
  const settingsManaged = await isSettingsStillManaged(state);
  return [
    wrapper.check,
    { id: "claude_statusline_targets", status: targetsOk ? "pass" : "warn", code: targetsOk ? "targets_ok" : "targets_missing" },
    { id: "claude_statusline_state_dir", status: stateDirOk ? "pass" : "warn", code: stateDirOk ? "state_dir_ok" : "state_dir_mismatch" },
    { id: "claude_statusline_state_file", status: state !== null ? "pass" : "warn", code: state !== null ? "state_file_ok" : "state_file_missing_or_invalid" },
    { id: "claude_statusline_settings", status: settingsManaged ? "pass" : "warn", code: settingsManaged ? "settings_ok" : "settings_not_managed" },
  ];
}
