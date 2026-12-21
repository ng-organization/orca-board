/**
 * 中文 CLI 常驻服务调度级别体检文案（按功能拆分的 cli_service 词典）。
 */
export const zhCnCliService = {
  "cli_service.doctor_scheduling_ok": "常驻服务调度级别正常（ProcessType={processType}）",
  "cli_service.doctor_scheduling_not_interactive": "常驻服务调度级别 ProcessType 为 {processType}（应为 {expected}）；请运行 orca service restart 自动更新并重启。",
  "cli_service.doctor_scheduling_missing": "常驻服务配置缺少 ProcessType（应为 {expected}）；请运行 orca service restart 自动补齐并重启。",
  "cli_service.doctor_scheduling_reload_needed": "常驻服务配置已为 {expected}，但运行中的 spawn type 仍为 {spawnType}；请运行 orca service restart 重启生效。",
  "cli_service.doctor_scheduling_query_failed": "常驻服务配置已为 {expected}，但查询运行中的 spawn type 失败（{detail}）；请检查 launchctl 状态或运行 orca service status 核对。",
  "cli_service.doctor_tm_exclusion_ok": "时光机器已排除工作副本父目录（{count} 个）",
  "cli_service.doctor_tm_exclusion_warn": "以下工作副本父目录尚未排除出时光机器备份：{dirs}",
  "cli_service.doctor_tm_exclusion_hint": "请执行：{commands}",
} as const;
