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
  "cli_service.hint_tailscale_not_installed": "后台服务已启动，但未在服务 PATH（或 macOS Tailscale App 默认路径）找到 tailscale 命令，暂无法识别本机 ts.net 域名（经 Tailscale 访问将返回 403）。请安装 Tailscale，或在配置文件设置 [tailscale].bin（或设置 ORCA_TAILSCALE_BIN 后重新运行 orca service install），并可运行 orca tailscale check 核对。",
  "cli_service.hint_tailscale_not_running": "后台服务已启动，但 Tailscale 当前未处于运行状态，暂无法识别本机 ts.net 域名（经 Tailscale 访问将返回 403）。请运行 tailscale up 登录连接（后台会自动刷新识别），并可运行 orca tailscale check 核对。",
  "cli_service.hint_tailscale_invalid_json": "后台服务已启动，但调用 tailscale status --json 未返回有效 JSON（如配置的可执行文件未走 CLI 模式），无法识别本机 ts.net 域名。请检查配置文件的 [tailscale].bin 或 ORCA_TAILSCALE_BIN 配置，并运行 orca tailscale check 排查。",
  "cli_service.hint_tailscale_missing_dns_name": "后台服务已启动，但 Tailscale 未返回本机 Self.DNSName，暂无法识别本机 ts.net 域名（经 Tailscale 访问将返回 403）。请检查 MagicDNS 与 Tailscale 登录状态，并运行 orca tailscale check 排查。",
  "cli_service.hint_tailscale_unavailable": "后台服务已启动，但暂未能从 Tailscale 识别本机 ts.net 域名（经 Tailscale 访问可能返回 403）。请运行 orca tailscale check 检查 Tailscale 状态及 [tailscale].bin / ORCA_TAILSCALE_BIN 配置。",
} as const;
