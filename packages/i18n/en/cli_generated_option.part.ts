import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/cli_generated_option.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "cli_generated_option.resend_hint": "Resend with this ID: --{flag} {value}",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly cli_generated_option: typeof part;
  }
}
