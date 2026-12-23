import { defineTranslation } from "../src/types.ts";
import type { part as zhCnPart } from "../zh-CN/journal.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "journal.command_note_summary": "Record a rework reason, a mistake, or a review or judge verdict not reported to the work group",
  "journal.command_list_by_issue_summary": "List what happened to an issue in a project and which stage it is at",
  "journal.command_list_by_time_summary": "List what happened within a period",
  "journal.command_list_open_summary": "List unfinished issues and which stage each is at",
});
