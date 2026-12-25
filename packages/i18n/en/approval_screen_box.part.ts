import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/approval_screen_box.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "approval_screen_box.chevron_note":
    "Lines starting with › are terminal rows (long commands may span multiple rows); other wraps fit this card",
  "approval_screen_box.home_note":
    "〈HOME〉 stands for the full path of your home directory in the original text",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly approval_screen_box: typeof part;
  }
}
