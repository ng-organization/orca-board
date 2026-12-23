import { defineTranslation } from "../src/types.ts";
import type { part as zhCnPart } from "../zh-CN/work_overview_cli.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "work_overview_cli.command_overview_summary": "Show issues that are Waiting on you, In progress, Queued, or Recently completed",
});
