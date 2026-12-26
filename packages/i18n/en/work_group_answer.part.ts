import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/work_group_answer.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "work_group_answer.command_summary": "Answer a question that is waiting on a decision: deliver the answer to the AI that asked and mark it as answered",
  "work_group_answer.answered": "Answered {entryId}; delivered to {terminal}",
  "work_group_answer.recorded": "Marked {entryId} as answered; nothing was sent",
  "work_group_answer.already_answered": "{entryId} was already answered at {at}, so nothing was sent. That answer: {text}\nTo change it, send this AI a normal message.",
  "work_group_answer.superseded": "Question updated; nothing was sent. Read the new question and answer {entryId} again (version {version}):\n{question}\nOptions:\n{options}\nRecommended: {recommendation}",
  "work_group_answer.pending": "Answer accepted for [entry {entryId}]; sending at {sendAt}.",
  "work_group_answer.not_found": "Recorded not found for [entry {entryId}].",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly work_group_answer: typeof part;
  }
}
