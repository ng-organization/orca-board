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
  "alerts.push.watchdog_body": "{subject} · {reason}",
  "alerts.push.watchdog_liaison": "现任对接 {name}",
  "alerts.push.watchdog_ambiguous": "（多个对接，分不清）",
  "alerts.push.watchdog_helper": "{name}（{parent} 的帮手）",
  "alerts.push.watchdog_orphan": "{name}（上级已退出）",
  "alerts.push.watchdog_orphan_unknown": "{name}（上级已退出，归属不明）",
  "alerts.push.watchdog_reason_quota_prompt": "额度已满",
  "alerts.push.watchdog_reason_trust_prompt": "等待信任确认",
  "alerts.push.watchdog_reason_approval_prompt": "等待权限批准",
  "alerts.push.watchdog_reason_terminal_error": "出错",
  "alerts.push.watchdog_reason_unexpected_exit": "意外退出",
  "alerts.push.watchdog_reason_lost_background_wait": "后台命令结束未唤醒",
  "alerts.push.watchdog_reason_background_timeout": "后台命令超时无新输出",
  "alerts.push.watchdog_reason_silent_timeout": "静默超时",
} as const;
