import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/ask_page.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "ask_page.tab_answer": "Answer",
  "ask_page.tab_action": "Action",
  "ask_page.waiting_duration": "Waiting {v}",
  "ask_page.impact_unanswered": "If unanswered: ",
  "ask_page.impact_not_done": "If not done: ",
  "ask_page.mark_answered": "Mark as answered",
  "ask_page.confirm_option": "Confirm: ",
  "ask_page.mark_done": "Mark as done",
  "ask_page.report": "Report",
  "ask_page.report_placeholder": "Describe the problem…",
  "ask_page.report_prefix": "Problem: ",
  "ask_page.sending_in": "Sending in {v}s",
  "ask_page.undo": "Undo",
  "ask_page.question_updated": "Question updated",
  "ask_page.question_updated_body": "Your {time} answer “{v}” was not sent. Read the new question and answer again.",
  "ask_page.failed_body": "Your answer: “{v}”. This AI is closed; this question still needs an answer.",
  "ask_page.no_liaison_body": "Your answer: “{v}”. No liaison is available right now; this question still needs an answer.",
  "ask_page.send_failed_body": "Your answer “{v}” was not sent; this question still needs an answer.",
  "ask_page.machine_offline_body": "Your answer: “{v}”. The target machine is unreachable; this question still needs an answer.",
  "ask_page.unavailable_body": "Your answer: “{v}”. Could not read the backend or terminal right now; please try again.",
  "ask_page.undo_failed": "Could not undo. Please try again.",
  "ask_page.check_failed": "Could not send check request. Please try again.",
  "ask_page.forward_liaison": "Forward to Liaison",
  "ask_page.checking_conversation": "Checking the conversation…",
  "ask_page.checking_conversation_body": "Once your answer is found, this question is cleared. If not, it is noted here.",
  "ask_page.checking_not_found": "No answer was found in the conversation; this question still needs an answer.",
  "ask_page.approvals_elsewhere": "{count} AIs waiting for approval",
  "ask_page.empty_title": "No items waiting on you",
  "ask_page.empty_body": "New items appear here",
  "ask_page.unreadable_notice": {
    one: "{count} source could not be read; this list may be incomplete",
    other: "{count} sources could not be read; this list may be incomplete",
  },
  "ask_page.risk_cost": "Costs money",
  "ask_page.risk_external": "Sent externally",
  "ask_page.risk_irreversible": "Irreversible",
  "ask_page.risk_unknown": "Impact unclear",
  "ask_page.device_phone": "Phone",
  "ask_page.device_computer": "Computer",
  "ask_page.device_any": "Phone or computer",
  "ask_page.cancel": "Cancel",
  "ask_page.view_all": "View all {n}",
  "ask_page.back_to_overview": "Back to overview",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly ask_page: typeof part;
  }
}
