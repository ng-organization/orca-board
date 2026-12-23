import { t, type Locale, type LocalizedText } from "@orca-board/i18n";

const STEP_I18N_KEY_ENTRIES = [
  ["conversations.get", "errors.step.conversations_get"],
  ["conversations.listSessions", "errors.step.conversations_list_sessions"],
  ["conversations.getOutput", "errors.step.conversations_get_output"],
  ["conversations.subscribe", "errors.step.conversations_subscribe"],
  ["agents.sendMessage", "errors.step.agents_send_message"],
  ["agents.uploadImage", "errors.step.agents_upload_image"],
  ["agents.interrupt", "errors.step.agents_interrupt"],
  ["agents.list", "errors.step.agents_list"],
  ["agents.markRead", "errors.step.agents_mark_read"],
  ["agents.rename", "errors.step.agents_rename"],
  ["agents.launch", "errors.step.agents_launch"],
  ["agents.listSlashCommands", "errors.step.agents_list_slash_commands"],
  ["agents.listFiles", "errors.step.agents_list_files"],
  ["questions.list", "errors.step.questions_list"],
  ["questions.answer", "errors.step.questions_answer"],
  ["devices.list", "errors.step.devices_list"],
  ["devices.revoke", "errors.step.devices_revoke"],
  ["pairing.create", "errors.step.pairing_create"],
  ["pairing.exchange", "errors.step.pairing_exchange"],
  ["issues.list", "errors.step.issues_list"],
  ["issues.get", "errors.step.issues_get"],
  ["ci.list", "errors.step.ci_list"],
  ["quota.list", "errors.step.quota_list"],
  ["quota.forAgent", "errors.step.quota_for_agent"],
  ["terminals.readScreen", "errors.step.terminals_read_screen"],
  ["terminals.watchScreen", "errors.step.terminals_watch_screen"],
  ["terminals.resizeScreen", "errors.step.terminals_resize_screen"],
  ["terminals.sendScreenInput", "errors.step.terminals_send_screen_input"],
  ["terminals.pin", "errors.step.terminals_pin"],
  ["events.subscribe", "errors.step.events_subscribe"],
  ["board.getSettings", "errors.step.board_get_settings"],
  ["board.listRecentErrors", "errors.step.board_list_recent_errors"],
  ["alerts.getPushConfig", "errors.step.alerts_config"],
  ["alerts.subscribePush", "errors.step.alerts_update"],
  ["alerts.unsubscribePush", "errors.step.alerts_update"],
  ["alerts.sendTestPush", "errors.step.alerts_update"],
  ["alerts.rotateVapid", "errors.step.alerts_update"],
  ["alerts.reportPresence", "errors.step.alerts_update"],
  ["workGroups.refreshRoleCli", "errors.step.work_groups_refresh_cli"],
] as const;

type StepI18nKey = (typeof STEP_I18N_KEY_ENTRIES)[number][1] | "errors.step.fallback";

const STEP_I18N_KEY_MAP = new Map<string, StepI18nKey>(STEP_I18N_KEY_ENTRIES);

export function formatErrorStepLabel(locale: Locale, step: string | null): LocalizedText {
  const key = step !== null ? (STEP_I18N_KEY_MAP.get(step) ?? "errors.step.fallback") : "errors.step.fallback";
  return t(locale, key);
}
