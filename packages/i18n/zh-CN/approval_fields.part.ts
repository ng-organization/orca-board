import type {} from "../src/message-parts.ts";

/** 批准卡按项分开排时各参数段的中文标签。 */
export const part = {
  "approval_fields.file_path": "文件",
  "approval_fields.content": "要写的内容",
  "approval_fields.old_string": "旧内容",
  "approval_fields.new_string": "新内容",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly approval_fields: typeof part;
  }
}
