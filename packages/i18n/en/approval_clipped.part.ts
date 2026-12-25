import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/approval_clipped.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "approval_clipped.rotate_portrait":
    "The full request is not visible. Rotate to portrait, or approve in its terminal.",
  "approval_clipped.hide_keyboard":
    "The full request is not visible. Hide the keyboard, or approve in its terminal.",
  "approval_clipped.hide_keyboard_and_rotate":
    "The full request is not visible. Hide the keyboard and rotate to portrait, or approve in its terminal.",
  "approval_clipped.taller_window":
    "The full request is not visible. Make the window taller, or approve in its terminal.",
  "approval_clipped.terminal_only":
    "The full request is not visible. Approve in its terminal.",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly approval_clipped: typeof part;
  }
}
