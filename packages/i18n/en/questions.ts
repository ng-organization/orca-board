import { defineTranslation } from "../src/types.ts";
import type { zhCnQuestions } from "../zh-CN/questions.ts";

export const enQuestions = defineTranslation<typeof zhCnQuestions>()({
  "questions.refresh_button": "Refresh",
  "questions.number_label": "Question #{number}",
  "questions.kind_approval": "Approval",
  "questions.kind_ask_user": "Question",
  "questions.kind_login": "Login",
  "questions.source_terminal_only_badge": "Answer in terminal",
  "questions.source_login_only_badge": "Log in on machine",
  "questions.worker_role_badge": "Worker role",
  "questions.agent_unknown": "Unlinked AI",
  "questions.raw_text": "{text}",
  "questions.approval_tool_label": "Tool: {toolName}",
  "questions.approval_command_label": "Command",
  "questions.approval_input_label": "Parameters",
  "questions.approval_allow_once": "Allow once",
  "questions.approval_allow_suggestion": "Allow & apply: {label}",
  "questions.approval_scope_session": "This session only",
  "questions.approval_scope_local": "Local settings",
  "questions.approval_worker_scope_note":
    "For worker roles, standing approvals apply to this session only and are never saved to settings files.",
  "questions.approval_deny_reason_placeholder":
    "Optional: reason or guidance for denying…",
  "questions.approval_deny_reason_aria": "Reason for denying",
  "questions.approval_deny_button": "Deny",
  "questions.submitting": "Submitting…",
  "questions.ask_item_index": "Question #{index}",
  "questions.ask_multi_hint": "Select one or more",
  "questions.ask_single_hint": "Select one",
  "questions.ask_recommended_badge": "Recommended",
  "questions.ask_freetext_label": "Custom answer",
  "questions.ask_freetext_placeholder": "Type your answer…",
  "questions.ask_submit_button": "Submit answer",
  "questions.ask_batch_incomplete": {
    one: "{count} question left to answer before submitting.",
    other: "{count} questions left to answer before submitting.",
  },
  "questions.observed_notice":
    "This AI was not started with a single-run hook. Approve or answer directly in its terminal.",
  "questions.observed_fallback_screen_label": "Terminal screen (read-only)",
  "questions.observed_options_readonly_label": "Detected options (read-only)",
  "questions.login_agent_notice":
    "This AI is waiting for login. Complete login directly on machine {machine}. The board never enters passwords or forwards login links.",
  "questions.login_machine_notice":
    "Machine {machine} requires re-login. Complete login directly on that machine. The board never enters passwords or forwards login links.",
  "questions.feedback_answered": "Answer submitted.",
  "questions.feedback_already_answered":
    "This question was already answered elsewhere. The list has been refreshed.",
  "questions.feedback_withdrawn":
    "This question was withdrawn or handled in the terminal. The list has been refreshed.",
  "questions.error_not_answerable":
    "This question cannot be answered on the board. Handle it in its terminal or machine.",
  "questions.error_board_device_required":
    "Answering requires a paired board device credential. Re-open the board via orca open.",
  "questions.error_invalid_answer":
    "The submitted answer is incomplete or does not match the question options. Check and retry.",
  "questions.error_stale_dismiss": "Dismiss",
});
