import type {} from "../src/message-parts.ts";

export const part = {
  "approval_screen_box.chevron_note":
    "带 › 的是终端上的一行（长命令会占几行），其余是卡上折的",
  "approval_screen_box.home_note":
    "〈HOME〉 处的原文是你主目录的完整路径",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly approval_screen_box: typeof part;
  }
}
