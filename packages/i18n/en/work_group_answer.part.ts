import { defineTranslation } from "../src/types.ts";
import type { part as zhCnPart } from "../zh-CN/work_group_answer.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "work_group_answer.command_summary": "Answer a decide report: deliver the answer to the AI that asked and record it",
  "work_group_answer.answered": "Answered {entryId}; delivered to {terminal}",
  "work_group_answer.recorded": "Recorded the answer to {entryId}; nothing was sent",
  "work_group_answer.already_answered": "{entryId} was already answered at {at}, so nothing was sent. That answer: {text}\nTo change it, send this AI a normal message.",
  "work_group_answer.superseded": "The question has changed, so nothing was sent. Read the latest wording before answering {entryId} (version {version}):\n{question}\nOptions:\n{options}\nRecommended: {recommendation}",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly work_group_answer: typeof part;
  }
}
