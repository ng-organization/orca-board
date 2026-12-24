import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/approval_readonly.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "approval_readonly.unrecognized":
    "Could not recognize the approval box on the terminal screen. Approve in its terminal.",
  "approval_readonly.too_long":
    "This content is too long for the board to read in full. Approve in its terminal.",
  "approval_readonly.pending":
    "Another file change or command is waiting. Approve in its terminal.",
  "approval_readonly.home_path":
    "The approval box contains a home directory path. Approve in its terminal.",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly approval_readonly: typeof part;
  }
}
