import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/board_approval.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "board_approval.run_command": "Run command",
  "board_approval.write_file": "Write file",
  "board_approval.write_file_named": "Write file {file}",
  "board_approval.open_url": "Open URL",
  "board_approval.open_url_target": "Open URL {url}",
  "board_approval.title_with_command": "{summary}\n{command}",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly board_approval: typeof part;
  }
}
