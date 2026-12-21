import type { MessageKey } from "@orca-board/i18n";

export const WORK_GROUP_I18N_KEYS = {
  OPTION_DEVICE_MACHINE: "cli.help.option_device_machine",
  COMMAND_DEVICE_CHECK_SUMMARY: "cli.help.command.device.check",
  COMMAND_WORK_GROUPS_START_SUMMARY: "cli.help.command.work_groups.start",
  COMMAND_WORK_GROUPS_LIST_SUMMARY: "cli.help.command.work_groups.list",
  COMMAND_WORK_GROUPS_GET_SUMMARY: "cli.help.command.work_groups.get",
  COMMAND_WORK_GROUPS_CHECK_DEVICE_SUMMARY:
    "cli.help.command.work_groups.check_device",
  COMMAND_WORK_GROUPS_SPAWN_SUMMARY: "cli.help.command.work_groups.spawn",
  COMMAND_WORK_GROUPS_REPORT_SUMMARY: "cli.help.command.work_groups.report",
  COMMAND_WORK_GROUPS_SET_QUEUE_SUMMARY:
    "cli.help.command.work_groups.set_queue",
  COMMAND_WORK_GROUPS_WAIT_SUMMARY: "cli.help.command.work_groups.wait",
  COMMAND_WORK_GROUPS_WAIT_ALL_SUMMARY: "cli.help.command.work_groups.wait_all",
  COMMAND_WORK_GROUPS_DISBAND_SUMMARY: "cli.help.command.work_groups.disband",
  COMMAND_WORK_GROUPS_MERGE_SUMMARY: "cli.help.command.work_groups.merge",
  COMMAND_WORK_GROUPS_DISPATCH_SUMMARY:
    "cli.help.command.work_groups.dispatch",
  COMMAND_WORK_GROUPS_REPORT_DISPATCH_SUMMARY:
    "cli.help.command.work_groups.report_dispatch",
  COMMAND_SLOTS_ACQUIRE_SUMMARY: "cli.help.command.slots.acquire",
  COMMAND_SLOTS_RELEASE_SUMMARY: "cli.help.command.slots.release",
  COMMAND_SLOTS_LIST_SUMMARY: "cli.help.command.slots.list",
  REPORT_LABEL_PRESERVED: "cli.error.report_label_preserved",
  REPORT_LABEL_FAILED: "cli.error.report_label_failed",
  COMMAND_SIDE_SUMMARY: "cli_side.help.command.side",
  COMMAND_SIDE_WAIT_SUMMARY: "cli_side.help.command.wait",
  COMMAND_SIDE_START_SUMMARY: "cli_side.help.command.start",
  OPTION_SIDE_START_ROLE: "cli_side.help.start.option_role",
  OPTION_SIDE_START_PURPOSE: "cli_side.help.start.option_purpose",
  OPTION_SIDE_START_PROMPT: "cli_side.help.start.option_prompt",
  OPTION_SIDE_START_PROJECT_ID: "cli_side.help.start.option_project_id",
  OPTION_SIDE_START_OUTPUT_FILE: "cli_side.help.start.option_output_file",
  OPTION_SIDE_START_CWD: "cli_side.help.start.option_cwd",
  OPTION_SIDE_START_MACHINE: "cli_side.help.start.option_machine",
  OPTION_SIDE_START_AUTHOR_ROLE: "cli_side.help.start.option_author_role",
  OPTION_SIDE_START_AUTHOR_VENDOR: "cli_side.help.start.option_author_vendor",
  OPTION_SIDE_START_MARKER: "cli_side.help.start.option_marker",
  OPTION_SIDE_FILE: "cli_side.help.option_file",
  OPTION_SIDE_MARKER: "cli_side.help.option_marker",
  OPTION_SIDE_TIMEOUT_SECONDS: "cli_side.help.option_timeout_seconds",
  OPTION_SIDE_POLL_MS: "cli_side.help.option_poll_ms",
  OPTION_SIDE_TERMINAL_ID: "cli_side.help.option_terminal_id",
  OPTION_SIDE_SINCE_MS: "cli_side.help.option_since_ms",
  SIDE_WAIT_TIMEOUT: "cli_side.error.wait_timeout",
  SIDE_WAIT_STOPPED_INCOMPLETE: "cli_side.error.wait_stopped_incomplete",
  SIDE_WAIT_READ_FAILED: "cli_side.error.wait_read_failed",
} as const satisfies Readonly<Record<string, MessageKey>>;

export const WORK_GROUP_PROCEDURE_SUMMARY_I18N_KEYS = {
  "workGroups.start": WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_START_SUMMARY,
  "workGroups.list": WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_LIST_SUMMARY,
  "workGroups.get": WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_GET_SUMMARY,
  "workGroups.checkDevice":
    WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_CHECK_DEVICE_SUMMARY,
  "workGroups.spawn": WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_SPAWN_SUMMARY,
  "workGroups.report": WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_REPORT_SUMMARY,
  "workGroups.setQueue":
    WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_SET_QUEUE_SUMMARY,
  "workGroups.wait": WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_WAIT_SUMMARY,
  "workGroups.waitAll":
    WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_WAIT_ALL_SUMMARY,
  "workGroups.disband":
    WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_DISBAND_SUMMARY,
  "workGroups.merge":
    WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_MERGE_SUMMARY,
  "workGroups.dispatch":
    WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_DISPATCH_SUMMARY,
  "workGroups.reportDispatch":
    WORK_GROUP_I18N_KEYS.COMMAND_WORK_GROUPS_REPORT_DISPATCH_SUMMARY,
  "slots.acquire": WORK_GROUP_I18N_KEYS.COMMAND_SLOTS_ACQUIRE_SUMMARY,
  "slots.release": WORK_GROUP_I18N_KEYS.COMMAND_SLOTS_RELEASE_SUMMARY,
  "slots.list": WORK_GROUP_I18N_KEYS.COMMAND_SLOTS_LIST_SUMMARY,
} as const satisfies Readonly<Record<string, MessageKey>>;
