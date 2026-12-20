import type { DiagnosticCheckItem } from "@orca-board/contract";
import {
  diagnoseClaudeStatusline,
  installClaudeStatusline,
  uninstallClaudeStatusline,
  type InstallClaudeStatuslineOptions,
  type InstallStatuslineOutcome,
  type ResolvedInstallPaths,
  type ResolvedRuntimePaths,
  type StatuslineDoctorCode,
  type UninstallStatuslineOutcome,
} from "@orca-board/host-runtime";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";

const INSTALL_WARN_KEY_BY_CODE = {
  state_missing: CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_STATE_MISSING,
  invalid_json: CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_WARN_INVALID_JSON,
  read_only: CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_WARN_READ_ONLY,
  unreadable: CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_WARN_UNREADABLE,
  conflict: CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_WARN_CONFLICT,
  unsupported_statusline: CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_WARN_UNSUPPORTED,
} as const;

const DOCTOR_KEY_BY_CODE: Readonly<Record<StatuslineDoctorCode, (typeof CLI_DETAIL_I18N_KEYS)[keyof typeof CLI_DETAIL_I18N_KEYS]>> = {
  wrapper_ok: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_WRAPPER_OK,
  wrapper_mode_insecure: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_WRAPPER_MODE_INSECURE,
  wrapper_missing_or_unreadable: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_WRAPPER_MISSING,
  targets_ok: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_TARGETS_OK,
  targets_missing: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_TARGETS_MISSING,
  state_dir_ok: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_STATE_DIR_OK,
  state_dir_mismatch: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_STATE_DIR_MISMATCH,
  state_file_ok: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_STATE_FILE_OK,
  state_file_missing_or_invalid: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_STATE_FILE_INVALID,
  settings_ok: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_SETTINGS_OK,
  settings_not_managed: CLI_DETAIL_I18N_KEYS.DOCTOR_STATUSLINE_SETTINGS_NOT_MANAGED,
};

function formatInstallOutcomeCheck(
  outcome: InstallStatuslineOutcome,
  translator: CliTranslator,
): DiagnosticCheckItem {
  if (outcome.status === "not_applicable") {
    if (outcome.code === "no_current") {
      return {
        id: "claude_statusline",
        status: "not_applicable",
        summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_NO_CURRENT),
        hint: translator(CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_NO_CURRENT_HINT),
      };
    }
    const key = outcome.code === "skipped"
      ? CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_SKIPPED
      : CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_NO_CLAUDE;
    return { id: "claude_statusline", status: "not_applicable", summary: translator(key) };
  }
  if (outcome.status === "pass") {
    const key = outcome.code === "refreshed"
      ? CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_REFRESHED
      : CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_INSTALLED;
    return { id: "claude_statusline", status: "pass", summary: translator(key) };
  }
  const warnKey = INSTALL_WARN_KEY_BY_CODE[outcome.code];
  const hint = outcome.code === "state_missing"
    ? translator(CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_STATE_MISSING_HINT)
    : undefined;
  return {
    id: "claude_statusline",
    status: "warn",
    summary: translator(warnKey),
    ...(hint !== undefined ? { hint } : {}),
  };
}

export async function runClaudeStatuslineSetupCheck(params: InstallClaudeStatuslineOptions & {
  readonly isInteractiveTty: boolean;
  readonly nonInteractive: boolean;
  readonly confirmPrompt: (message: string) => Promise<boolean>;
  readonly translator: CliTranslator;
}): Promise<DiagnosticCheckItem> {
  if (params.skip === true) {
    return formatInstallOutcomeCheck({ status: "not_applicable", code: "skipped" }, params.translator);
  }
  if (!params.nonInteractive && params.isInteractiveTty) {
    const accepted = await params.confirmPrompt(
      params.translator(CLI_DETAIL_I18N_KEYS.SETUP_STATUSLINE_CONFIRM_PROMPT),
    );
    if (!accepted) {
      return formatInstallOutcomeCheck({ status: "not_applicable", code: "skipped" }, params.translator);
    }
  }
  const outcome = installClaudeStatusline(params);
  return formatInstallOutcomeCheck(outcome, params.translator);
}

export function buildClaudeStatuslineDoctorChecks(params: {
  readonly installPaths: ResolvedInstallPaths;
  readonly runtimePaths: ResolvedRuntimePaths;
  readonly serviceStateDir: string | null;
  readonly translator: CliTranslator;
}): readonly DiagnosticCheckItem[] {
  const results = diagnoseClaudeStatusline({
    installPaths: params.installPaths,
    runtimePaths: params.runtimePaths,
    serviceStateDir: params.serviceStateDir,
  });
  return results.map((item) => ({
    id: item.id,
    status: item.status,
    summary: params.translator(DOCTOR_KEY_BY_CODE[item.code]),
  }));
}

export function runClaudeStatuslineUninstallStep(params: {
  readonly installPaths: ResolvedInstallPaths;
  readonly runtimePaths: ResolvedRuntimePaths;
  readonly serviceStateDir: string | null;
  readonly translator: CliTranslator;
}): { readonly outcome: UninstallStatuslineOutcome; readonly warnings: readonly string[] } {
  const outcome = uninstallClaudeStatusline({
    installPaths: params.installPaths,
    runtimePaths: params.runtimePaths,
    serviceStateDir: params.serviceStateDir,
  });
  if (outcome.kind === "not_installed" || outcome.kind === "restored") {
    return { outcome, warnings: [] };
  }
  if (outcome.kind === "skipped_user_modified") {
    return {
      outcome,
      warnings: [params.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_STATUSLINE_USER_MODIFIED)],
    };
  }
  return {
    outcome,
    warnings: [
      params.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_STATUSLINE_RESTORE_FAILED, {
        reason: outcome.code,
      }),
    ],
  };
}
