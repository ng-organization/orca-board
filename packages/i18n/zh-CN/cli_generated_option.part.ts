import type {} from "../src/message-parts.ts";

export const part = {
  "cli_generated_option.resend_hint": "用这个编号重发：--{flag} {value}",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly cli_generated_option: typeof part;
  }
}
