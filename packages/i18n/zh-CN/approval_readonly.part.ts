import type {} from "../src/message-parts.ts";

/** 手动起的 Claude 只读批准卡原因提示文案。 */
export const part = {
  "approval_readonly.unrecognized": "认不出终端上的批准框，请回终端批",
  "approval_readonly.too_long": "内容太长，看板读不全，请回终端批",
  "approval_readonly.pending": "另有改动或命令在等，请回终端批",
  "approval_readonly.home_path": "框里有主目录路径，请回终端批",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly approval_readonly: typeof part;
  }
}
