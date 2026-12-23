import type {} from "../src/message-parts.ts";

/** 左栏「要批准」行的中文操作类别与悬停提示文案。 */
export const part = {
  "board_approval.run_command": "跑命令",
  "board_approval.write_file": "写文件",
  "board_approval.write_file_named": "写文件 {file}",
  "board_approval.open_url": "打开网址",
  "board_approval.open_url_target": "打开网址 {url}",
  "board_approval.title_with_command": "{summary}\n{command}",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly board_approval: typeof part;
  }
}
