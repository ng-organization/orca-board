import { defineTranslation } from "../src/types.ts";
import type { zhCnAlerts } from "../zh-CN/alerts.ts";

export const enAlerts = defineTranslation<typeof zhCnAlerts>()({
  "alerts.push.brand_title": "orca-board",
  "alerts.push.single_body": "{agentName} · {projectName} · {action}",
  "alerts.push.merged_body": "{count} AIs {action} · {projects}",
  "alerts.push.project_count": "{projectName} {count}",
  "alerts.push.project_list_separator": ", ",
  "alerts.push.action_waiting_approval": "waiting for approval",
  "alerts.push.action_waiting_answer": "waiting for answer",
  "alerts.push.action_waiting_login": "waiting for login",
  "alerts.push.action_waiting": "waiting on you",
  "alerts.push.action_error": "error",
  "alerts.push.action_new_reply": "To review",
});
