import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/approval_fields.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "approval_fields.file_path": "File",
  "approval_fields.content": "Content",
  "approval_fields.old_string": "Old content",
  "approval_fields.new_string": "New content",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly approval_fields: typeof part;
  }
}
