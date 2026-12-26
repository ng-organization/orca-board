import {
  ALL_AI_HINT_I18N_KEYS,
  ALL_ERROR_MESSAGE_I18N_KEYS,
  type AllAiHintCode,
  type AllApiError,
  type AllErrorCode,
  type ErrorParams,
} from "@orca-board/contract";
import {
  enMessages,
  zhCnMessages,
  type EnMessages,
  type Locale,
  type MessageKey,
  type ZhCnMessages,
} from "@orca-board/i18n";
import { mapErrorCodeToExitCode, type CliExitCode } from "./exit-codes.ts";
import { RELEASE_I18N_KEYS } from "./release-i18n-keys.ts";
import {
  WORK_GROUP_I18N_KEYS,
  WORK_GROUP_PROCEDURE_SUMMARY_I18N_KEYS,
} from "./work-group-i18n-keys.ts";
export {
  CHECKOUT_VALIDATION_REASON_KEYS,
  describeLockedRollbackFailure,
  describePreLockRollbackFailure,
  describePreflightFailure,
  describeRecoveryFailure,
  describeUpgradePreconditionFailure,
} from "./release-failure-descriptors.ts";

export const CLI_DETAIL_I18N_KEYS = {
  USAGE_HEADER: "cli.help.usage_header",
  COMMANDS_HEADING: "cli.help.commands_heading",
  BUILTIN_COMMANDS_HEADING: "cli.help.builtin_commands_heading",
  SUBCOMMANDS_HEADING: "cli.help.subcommands_heading",
  GLOBAL_OPTIONS_HEADING: "cli.help.global_options_heading",
  OPTIONS_HEADING: "cli.help.options_heading",
  ENDPOINT: "cli.help.endpoint",
  ALLOWED_IDENTITIES: "cli.help.allowed_identities",
  ALIASES: "cli.help.aliases",
  ALIAS_INLINE: "cli.help.alias_inline",
  NO_PROCEDURE_OPTIONS: "cli.help.no_procedure_options",
  REQUIRED_LABEL: "cli.help.required_label",
  OPTIONAL_LABEL: "cli.help.optional_label",
  OPTION_URL: "cli.help.option_url",
  OPTION_ORCA_HOME: "cli.help.option_orca_home",
  OPTION_PORT: "cli.help.option_port",
  OPTION_SERVICE_NAME: "cli.help.option_service_name",
  OPTION_TIMEOUT_MS: "cli.help.option_timeout_ms",
  OPTION_DEVICE_NAME: "cli.help.option_device_name",
  OPTION_DEVICE_ID: "cli.help.option_device_id",
  OPTION_RUN_ON: "cli.help.option_run_on",
  OPTION_RUN_CWD: "cli.help.option_run_cwd",
  OPTION_RUN_NAME: "cli.help.option_run_name",
  OPTION_RUN_HOOK_URL: "cli.help.option_run_hook_url",
  OPTION_RUN_WORKER: "cli.help.option_run_worker",
  OPTION_INPUT_JSON: "cli.help.option_input_json",
  OPTION_NON_INTERACTIVE: "cli.help.option_non_interactive",
  OPTION_JSON: "cli.help.option_json",
  OPTION_ADOPT: "cli.help.option_adopt",
  OPTION_FROM_CHECKOUT: "cli.help.option_from_checkout",
  OPTION_SKIP_SERVICE: "cli.help.option_skip_service",
  OPTION_SKIP_TAILSCALE: "cli.help.option_skip_tailscale",
  OPTION_SKIP_PAIR: "cli.help.option_skip_pair",
  OPTION_HELP: "cli.help.option_help",
  OPTION_COMMAND_HELP: "cli.help.option_command_help",
  OPTION_VERSION: "cli.help.option_version",
  COMMAND_OPEN_SUMMARY: "cli.help.command.open",
  COMMAND_SERVE_SUMMARY: "cli.help.command.serve",
  COMMAND_SERVICE_SUMMARY: "cli.help.command.service",
  ...RELEASE_I18N_KEYS,
  ...WORK_GROUP_I18N_KEYS,
  COMMAND_PAIR_SUMMARY: "cli.help.command.pair",
  COMMAND_DEVICE_SUMMARY: "cli.help.command.device",
  COMMAND_DEVICE_LS_SUMMARY: "cli.help.command.device.ls",
  COMMAND_DEVICE_REVOKE_SUMMARY: "cli.help.command.device.revoke",
  COMMAND_TAILSCALE_SUMMARY: "cli.help.command.tailscale",
  COMMAND_TAILSCALE_CHECK_SUMMARY: "cli.help.command.tailscale.check",
  COMMAND_RUN_SUMMARY: "cli.help.command.run",
  COMMAND_AGENTS_LIST_SUMMARY: "cli.help.command.agents.list",
  COMMAND_QUESTIONS_REGISTER_SUMMARY: "cli.help.command.questions.register",
  COMMAND_QUESTIONS_WAIT_SUMMARY: "cli.help.command.questions.wait",
  COMMAND_QUESTIONS_CANCEL_SUMMARY: "cli.help.command.questions.cancel",
  COMMAND_ALERTS_ROTATE_VAPID_SUMMARY: "cli.help.command.alerts.rotate_vapid",
  COMMAND_WATCHDOG_STATUS_SUMMARY: "cli_watchdog.help.command.status",
  COMMAND_WATCHDOG_FEEDBACK_SUMMARY: "cli_watchdog.help.command.feedback",
  COMMAND_WATCHDOG_STATS_SUMMARY: "cli_watchdog.help.command.stats",
  BACKEND_NOT_RUNNING: "cli.error.backend_not_running",
  MERGE_CONNECTION_LOST: "cli.error.merge_connection_lost",
  CREDENTIAL_MISSING: "cli.error.credential_missing",
  CREDENTIAL_INVALID: "cli.error.credential_invalid",
  CREDENTIAL_UNREADABLE: "cli.error.credential_unreadable",
  SERVICE_UNSUPPORTED_PLATFORM: "cli.error.service_unsupported_platform",
  SERVICE_NOT_INSTALLED: "cli.error.service_not_installed",
  SERVICE_MANAGER_UNAVAILABLE: "cli.error.service_manager_unavailable",
  SERVICE_NOT_READY: "cli.error.service_not_ready",
  SERVICE_EXITED: "cli.error.service_exited",
  SERVICE_STILL_STARTING: "cli.error.service_still_starting",
  SERVICE_COMMAND_FAILED: "cli.error.service_command_failed",
  PAIR_REQUIRES_TTY: "cli.error.pair_requires_tty",
  TAILSCALE_NOT_READY: "cli.error.tailscale_not_ready",
  SERVER_ENTRY_NOT_FOUND: "cli.error.server_entry_not_found",
  UNKNOWN_COMMAND: "cli.error.unknown_command",
  INVALID_OPTION: "cli.error.invalid_option",
  INVALID_CONFIG: "cli.error.invalid_config",
  INVALID_CONFIG_NO_LINE: "cli.error.invalid_config_no_line",
  CONFIG_UNREADABLE: "cli.error.config_unreadable",
  BROWSER_OPEN_FAILED: "cli.error.browser_open_failed",
  ISOLATED_RUN_OWNER_PATH_BLOCKED: "cli.error.isolated_run_owner_path_blocked",
  ISOLATED_RUN_OWNER_PORT_BLOCKED: "cli.error.isolated_run_owner_port_blocked",
  ISOLATED_RUN_OWNER_SERVICE_BLOCKED: "cli.error.isolated_run_owner_service_blocked",
  ISOLATED_RUN_OWNER_COPY_BLOCKED: "cli.error.isolated_run_owner_copy_blocked",
  CONFIG_REASON_TOML_SYNTAX: "cli.config.reason.toml_syntax",
  CONFIG_REASON_TOML_PARSE_FAILED: "cli.config.reason.toml_parse_failed",
  CONFIG_REASON_INVALID_HOST: "cli.config.reason.invalid_host",
  CONFIG_REASON_INVALID_PORT: "cli.config.reason.invalid_port",
  CONFIG_REASON_INVALID_PORT_VALUE: "cli.config.reason.invalid_port_value",
  CONFIG_REASON_INVALID_URL: "cli.config.reason.invalid_url",
  CONFIG_REASON_UNRECOGNIZED_KEYS: "cli.config.reason.unrecognized_keys",
  CONFIG_REASON_SCHEMA_VALIDATION: "cli.config.reason.schema_validation",
  CONFIG_HINT_TOML_SYNTAX: "cli.config.hint.toml_syntax",
  CONFIG_HINT_TOML_UTF8: "cli.config.hint.toml_utf8",
  CONFIG_HINT_SERVER_HOST: "cli.config.hint.server_host",
  CONFIG_HINT_SERVER_PORT: "cli.config.hint.server_port",
  CONFIG_HINT_INVALID_URL: "cli.config.hint.invalid_url",
  CONFIG_HINT_UNRECOGNIZED_KEYS: "cli.config.hint.unrecognized_keys",
  CONFIG_HINT_CHECK_DEFAULTS: "cli.config.hint.check_defaults",
  PAIR_SCREEN_TITLE: "cli.pair.screen_title",
  PAIR_SCAN_HINT: "cli.pair.scan_hint",
  PAIR_SHORT_CODE_LABEL: "cli.pair.short_code_label",
  PAIR_BOARD_URL_LABEL: "cli.pair.board_url_label",
  PAIR_EXPIRES_LABEL: "cli.pair.expires_label",
  PAIR_EXIT_HINT: "cli.pair.exit_hint",
  TAILSCALE_ISSUE_NOT_INSTALLED: "cli.tailscale.issue.not_installed",
  TAILSCALE_ISSUE_INVALID_STATUS_JSON: "cli.tailscale.issue.invalid_status_json",
  TAILSCALE_ISSUE_STATUS_FAILED: "cli.tailscale.issue.status_failed",
  TAILSCALE_ISSUE_NOT_RUNNING: "cli.tailscale.issue.not_running",
  TAILSCALE_ISSUE_MISSING_DNS_NAME: "cli.tailscale.issue.missing_dns_name",
  TAILSCALE_ISSUE_MAGIC_DNS_DISABLED: "cli.tailscale.issue.magic_dns_disabled",
  TAILSCALE_ISSUE_HTTPS_DISABLED: "cli.tailscale.issue.https_disabled",
  TAILSCALE_ISSUE_SERVE_STATUS_FAILED: "cli.tailscale.issue.serve_status_failed",
  TAILSCALE_ISSUE_SERVE_NOT_CONFIGURED: "cli.tailscale.issue.serve_not_configured",
  TAILSCALE_ISSUE_FUNNEL_ENABLED: "cli.tailscale.issue.funnel_enabled",
  SERVICE_HINT_TAILSCALE_NOT_INSTALLED: "cli_service.hint_tailscale_not_installed",
  SERVICE_HINT_TAILSCALE_NOT_RUNNING: "cli_service.hint_tailscale_not_running",
  SERVICE_HINT_TAILSCALE_INVALID_JSON: "cli_service.hint_tailscale_invalid_json",
  SERVICE_HINT_TAILSCALE_MISSING_DNS_NAME: "cli_service.hint_tailscale_missing_dns_name",
  SERVICE_HINT_TAILSCALE_UNAVAILABLE: "cli_service.hint_tailscale_unavailable",
  OPEN_TAILSCALE_FALLBACK_NOTICE: "cli.open.tailscale_fallback_notice",
  COMMAND_SUDO_SUMMARY: "cli.help.command.sudo",
  COMMAND_ASKPASS_SUMMARY: "cli.help.command.askpass",
  OPTION_ASKPASS_REASON: "cli.help.option_askpass_reason",
  ASKPASS_MISSING_REASON: "errors.askpass.missing_reason",
  ASKPASS_REASON_TOO_LONG: "errors.askpass.reason_too_long",
  ASKPASS_MISSING_COMMAND: "errors.askpass.missing_command",
  ASKPASS_UNKNOWN_OPTION: "errors.askpass.unknown_option",
  ASKPASS_UNSUPPORTED_PROGRAM: "errors.askpass.unsupported_program",
  ASKPASS_UNSUPPORTED_USAGE: "errors.askpass.unsupported_usage",
  ASKPASS_COMMAND_TOO_LONG: "errors.askpass.command_too_long",
  ASKPASS_REJECTED: "errors.askpass.rejected",
  ASKPASS_EXPIRED: "errors.askpass.expired",
  ASKPASS_CANCELLED: "errors.askpass.cancelled",
  ASKPASS_NOT_RUNNING: "errors.askpass.not_running",
  ASKPASS_CONNECTION_LOST: "errors.askpass.connection_lost",
  ASKPASS_BACKEND_REFUSED: "errors.askpass.backend_refused",
  ASKPASS_SOCKET_INSECURE: "errors.askpass.socket_insecure",
  ASKPASS_LAUNCH_FAILED: "errors.askpass.launch_failed",
  ASKPASS_STDOUT_IS_TERMINAL: "errors.askpass.stdout_is_terminal",
  ASKPASS_SESSION_MISSING: "errors.askpass.session_missing",
  ASKPASS_UNSUPPORTED_PROMPT: "errors.askpass.unsupported_prompt",
  ASKPASS_OUTPUT_CLOSED: "errors.askpass.output_closed",
} as const satisfies Readonly<Record<string, MessageKey>>;

export type CliDetailKey =
  (typeof CLI_DETAIL_I18N_KEYS)[keyof typeof CLI_DETAIL_I18N_KEYS];

type AllErrorMessageI18nKey =
  (typeof ALL_ERROR_MESSAGE_I18N_KEYS)[AllErrorCode];

type AllAiHintI18nKey =
  (typeof ALL_AI_HINT_I18N_KEYS)[AllAiHintCode];

/** Dictionary entries that are one plain string in both languages; plural entries cannot be a command summary. */
export type PlainTextKey = {
  [Key in MessageKey]: ZhCnMessages[Key] extends string ? (EnMessages[Key] extends string ? Key : never) : never;
}[MessageKey];

export type CliMessageKey =
  | AllErrorMessageI18nKey
  | AllAiHintI18nKey
  | CliDetailKey
  | PlainTextKey;

export type CliTranslator = (
  key: CliMessageKey,
  params?: ErrorParams,
) => string;

export const PROCEDURE_SUMMARY_I18N_KEYS: Readonly<
  Record<string, CliDetailKey>
> = {
  "agents.list": CLI_DETAIL_I18N_KEYS.COMMAND_AGENTS_LIST_SUMMARY,
  "questions.register": CLI_DETAIL_I18N_KEYS.COMMAND_QUESTIONS_REGISTER_SUMMARY,
  "questions.wait": CLI_DETAIL_I18N_KEYS.COMMAND_QUESTIONS_WAIT_SUMMARY,
  "questions.cancel": CLI_DETAIL_I18N_KEYS.COMMAND_QUESTIONS_CANCEL_SUMMARY,
  "alerts.rotateVapid": CLI_DETAIL_I18N_KEYS.COMMAND_ALERTS_ROTATE_VAPID_SUMMARY,
  ...WORK_GROUP_PROCEDURE_SUMMARY_I18N_KEYS,
  "watchdog.status": CLI_DETAIL_I18N_KEYS.COMMAND_WATCHDOG_STATUS_SUMMARY,
  "watchdog.feedback": CLI_DETAIL_I18N_KEYS.COMMAND_WATCHDOG_FEEDBACK_SUMMARY,
  "watchdog.stats": CLI_DETAIL_I18N_KEYS.COMMAND_WATCHDOG_STATS_SUMMARY,
};

const PLACEHOLDER_PATTERN = /\{([A-Za-z][A-Za-z0-9_]*)\}/gu;

export function resolveCliLocale(
  env: Readonly<Record<string, string | undefined>>,
): Locale {
  for (const key of ["ORCA_LANG", "LC_ALL", "LC_MESSAGES", "LANG"]) {
    const raw = env[key]?.trim();
    if (raw === undefined || raw.length === 0) {
      continue;
    }
    const lower = raw.toLowerCase();
    if (lower.startsWith("zh")) {
      return "zh-CN";
    }
    if (lower.startsWith("en")) {
      return "en";
    }
  }
  return "zh-CN";
}

function formatTemplate(template: string, params?: ErrorParams): string {
  if (params === undefined) {
    return template;
  }
  return template.replace(PLACEHOLDER_PATTERN, (full, name: string) => {
    const value = params[name];
    return value !== undefined ? String(value) : full;
  });
}

export function createI18nCliTranslator(locale: Locale): CliTranslator {
  const dictionary = locale === "zh-CN" ? zhCnMessages : enMessages;
  return (key: CliMessageKey, params?: ErrorParams): string =>
    formatTemplate(dictionary[key], params);
}

export const defaultCliTranslator: CliTranslator =
  createI18nCliTranslator("zh-CN");

export interface CliErrorEnvelope {
  readonly error: AllApiError & {
    readonly messageKey: AllErrorMessageI18nKey;
    readonly message: string;
    readonly aiHintKey: AllAiHintI18nKey;
    readonly aiHintText: string;
    readonly detailKey?: CliDetailKey;
    readonly detail?: string;
  };
}

export interface CliFailure {
  readonly exitCode: CliExitCode;
  readonly envelope: CliErrorEnvelope;
}

export interface BuildCliFailureOptions {
  readonly code: AllErrorCode;
  readonly params: ErrorParams;
  readonly retryable: boolean;
  readonly aiHint: AllAiHintCode;
  readonly detailKey?: CliDetailKey;
  readonly translator?: CliTranslator;
}

export function buildCliFailure(options: BuildCliFailureOptions): CliFailure {
  const translate = options.translator ?? defaultCliTranslator;
  const messageKey = ALL_ERROR_MESSAGE_I18N_KEYS[options.code];
  const aiHintKey = ALL_AI_HINT_I18N_KEYS[options.aiHint];
  return {
    exitCode: mapErrorCodeToExitCode(options.code),
    envelope: {
      error: {
        code: options.code,
        messageKey,
        message: translate(messageKey, options.params),
        params: options.params,
        retryable: options.retryable,
        aiHint: options.aiHint,
        aiHintKey,
        aiHintText: translate(aiHintKey, options.params),
        ...(options.detailKey !== undefined
          ? {
              detailKey: options.detailKey,
              detail: translate(options.detailKey, options.params),
            }
          : {}),
      },
    },
  };
}
