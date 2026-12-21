import { defineTranslation } from "../src/types.ts";
import type { zhCnQuestions } from "../zh-CN/questions.ts";

export const enQuestions = defineTranslation<typeof zhCnQuestions>()({
  "questions.refresh_button": "Refresh",
  "questions.raw_text": "{text}",
  "questions.approval_region_aria": "Pending approval",
  "questions.approval_default_prompt":
    "Waiting for your approval to run {toolName}",
  "questions.approval_allow_once": "Allow once",
  "questions.approval_allow_suggestion": "Allow & apply: {label} ({scope})",
  "questions.approval_readonly_suggestion": "{label} ({scope})",
  "questions.approval_scope_session": "This session only",
  "questions.approval_scope_local": "Local settings",
  "questions.approval_deny_button": "Deny",
  "questions.approval_manual_notice":
    "This AI was not started with orca run. Answer in its terminal.",
  "questions.decision_approved": "Approved: ",
  "questions.decision_denied": "Denied: ",
  "questions.submitting": "Submitting…",
  "questions.ask_region_aria": "Pending question",
  "questions.ask_progress": "Question {current} of {total}",
  "questions.ask_multi_hint": "Select one or more",
  "questions.ask_recommended_badge": "Recommended",
  "questions.ask_other_label": "Other",
  "questions.ask_other_placeholder": "Type your own…",
  "questions.ask_other_input_aria": "Other answer",
  "questions.ask_prev_button": "Previous",
  "questions.ask_next_button": "Next",
  "questions.ask_submit_button": "Submit",
  "questions.observed_options_readonly_label": "Detected options (read-only)",
  "questions.login_agent_notice":
    "This AI is waiting for login. Complete login directly on machine {machine}. The board never enters passwords or forwards login links.",
  "questions.login_agent_notice_unknown_machine":
    "This AI is waiting for login. Complete login directly in the terminal on that machine. The board never enters passwords or forwards login links.",
  "questions.login_machine_notice":
    "Machine {machine} requires re-login. Complete login directly on that machine. The board never enters passwords or forwards login links.",
  "questions.login_machine_notice_unknown_machine":
    "A machine requires re-login. Complete login directly on that machine. The board never enters passwords or forwards login links.",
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
  "questions.error_observed_free_text":
    "Manually started AIs only support picking listed options without free text. Handle this in the terminal.",
  "questions.mismatch_prompt_not_on_screen":
    "This prompt is no longer on the terminal screen and may already be handled. No keys were sent.",
  "questions.mismatch_question":
    "The question on the terminal screen does not match this card. No keys were sent.",
  "questions.mismatch_command":
    "The command on the terminal screen does not match this approval card. No keys were sent.",
  "questions.mismatch_option_missing":
    "One or more options are missing from the terminal screen. No keys were sent.",
  "questions.mismatch_option_order":
    "The option order on the terminal screen does not match this card. No keys were sent.",
  "questions.mismatch_approval_options":
    "The approval choices on the terminal screen do not match the expected prompt. No keys were sent.",
  "questions.mismatch_cursor":
    "Could not identify the active cursor position on the terminal screen. No keys were sent.",
  "questions.mismatch_screen_read_failed":
    "Could not read the terminal screen to verify this prompt. No keys were sent.",
  "questions.mismatch_post_key_send_failed":
    "An error occurred while sending keys. Keys may have been sent, and the terminal result cannot be confirmed. Check the terminal screen.",
  "questions.mismatch_post_key_screen_read_failed":
    "Keys were sent, but re-reading the terminal screen failed. The terminal result cannot be confirmed. Check the terminal screen.",
  "questions.mismatch_unchanged_after_keys":
    "Keys were sent, but the terminal screen did not change. Check the terminal screen to confirm the result.",
  "questions.error_submit_internal":
    "Failed to submit answer: An unexpected internal error occurred.",
  "questions.error_submit_internal_with_id":
    "Failed to submit answer. Retry shortly (error ID {errorId}).",
  "questions.error_stale_dismiss": "Dismiss",
});
