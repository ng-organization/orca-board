/**
 * 命令工具旁活命令（orca side）的中文帮助与报错文案。
 */
export const zhCnCliSide = {
  "cli_side.help.command.side": "旁活命令（wait）",
  "cli_side.help.command.wait": "等待旁活结论文件更新并写入结束记号",
  "cli_side.help.command.start": "起一个一次性旁活（调研、独立审查、原型），输出结论文件路径供 wait 使用",
  "cli_side.help.start.option_role": "旁活角色编号（必填，须是编排表里的第一层旁活角色）",
  "cli_side.help.start.option_purpose": "一句话说明用途（必填）",
  "cli_side.help.start.option_prompt": "交给旁活的完整任务说明（必填）",
  "cli_side.help.start.option_project_id": "关联的项目编号",
  "cli_side.help.start.option_output_file": "结论文件路径（默认放在数据目录里）",
  "cli_side.help.start.option_cwd": "旁活运行所在的目录（默认是数据目录里的独立目录）",
  "cli_side.help.start.option_machine": "在哪台机器上起（默认用这个 AI 程序的默认机器）",
  "cli_side.help.start.option_author_role": "被审内容的作者角色，用于检查不同家",
  "cli_side.help.start.option_author_vendor": "被审内容的作者厂商，用于检查不同家",
  "cli_side.help.start.option_marker": "结论末尾结束记号（默认：REVIEW-DONE）",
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
