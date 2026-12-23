/** 命令工具里由命令自己生成的参数：发送失败时印出来的中文提示。 */
export const part = {
  "cli.generated_option.resend_hint": "用这个编号重发：--{flag} {value}",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly cli_generated_option: typeof part;
  }
}
