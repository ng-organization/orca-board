/**
 * 命令工具旁活命令（orca side）的中文帮助与报错文案。
 */
export const zhCnCliSide = {
  "cli_side.help.command.side": "旁活命令（wait）",
  "cli_side.help.command.wait": "等待旁活结论文件更新并写入结束记号",
  "cli_side.help.option_file": "结论文件路径（也可作为位置参数传入）",
  "cli_side.help.option_marker": "结论末尾结束记号（默认：{marker}）",
  "cli_side.help.option_timeout_seconds": "最大等待秒数（默认：{timeoutSeconds}）",
  "cli_side.help.option_poll_ms": "轮询间隔毫秒数（默认：{pollMs}）",
  "cli_side.help.option_terminal_id": "关联旁活终端编号（终端停止且文件未写完时立即报错）",
  "cli_side.help.option_since_ms": "只认这个时刻及之后改过的文件（毫秒时间戳，默认：开始等待时）",
  "cli_side.error.wait_timeout": "等待旁活结论文件超时（{timeoutSeconds} 秒）：{filePath} 尚未更新并写入结束记号 {marker}。",
  "cli_side.error.wait_stopped_incomplete": "关联旁活终端（{terminalId}）已停止，但结论文件 {filePath} 尚未更新并写入结束记号 {marker}。",
  "cli_side.error.wait_read_failed": "无法读取旁活结论文件 {filePath}（文件系统错误：{fsErrorCode}）。",
} as const;
