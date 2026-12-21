/**
 * 中文提醒推送文案（按功能模块拆分的 alerts 词典）。
 * 键名统一以 `alerts.` 开头，使用 `lower_snake_case`。
 */
export const zhCnAlerts = {
  "alerts.push.brand_title": "orca-board",
  "alerts.push.single_body": "{agentName} · {projectName} · {action}",
  "alerts.push.merged_body": "{count} 个 AI {action} · {projects}",
  "alerts.push.project_count": "{projectName} {count}",
  "alerts.push.project_list_separator": "、",
  "alerts.push.action_waiting_approval": "等你批准",
  "alerts.push.action_waiting_answer": "等你回答",
  "alerts.push.action_waiting_login": "等你登录",
  "alerts.push.action_waiting": "等你处理",
  "alerts.push.action_error": "出错",
  "alerts.push.action_new_reply": "待查看",
} as const;
