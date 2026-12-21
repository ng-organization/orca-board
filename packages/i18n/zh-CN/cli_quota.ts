/**
 * 中文 CLI 额度工具探测与诊断文案（按功能拆分的 cli_quota 词典）。
 */
export const zhCnCliQuota = {
  "cli_quota.setup_configured": "{provider} 额度查询命令已自动写入 {file}",
  "cli_quota.setup_preserved": "{provider} 额度查询命令已保留现有配置",
  "cli_quota.setup_write_skipped": "已检测到 {provider} 额度工具（{toolName}），但未能自动写入 {file}",
  "cli_quota.setup_write_skipped_hint": "请手动在 {file} 的 [providers.{providerKey}] 下设置 quota_command。",
  "cli_quota.setup_missing_tool": "未检测到 {provider} 额度工具（{toolName}），安装命令：{installCommand}",
  "cli_quota.setup_missing_tool_hint": "安装后运行 orca setup 自动写入配置，然后刷新额度页。",
  "cli_quota.no_public_tool": "{provider} 暂时没有公开的查询工具",
  "cli_quota.doctor_configured_ok": "{provider} 额度查询命令已配置且可执行",
  "cli_quota.doctor_configured_missing_with_install": "{provider} 已配置额度查询命令，但未找到可执行文件；可运行 {installCommand} 安装 {toolName}。",
  "cli_quota.doctor_configured_missing": "{provider} 已配置额度查询命令，但未找到可执行文件",
  "cli_quota.doctor_detected_unconfigured": "已检测到 {provider} 额度工具（{toolName}），但尚未写入 {file}；请运行 orca setup 写入配置。",
  "cli_quota.doctor_missing_tool": "未配置 {provider} 额度工具（{toolName}），请运行 {installCommand} 安装，然后运行 orca setup 并刷新额度页。",
} as const;
