import type {} from "../src/message-parts.ts";

/** 批准卡原文框露不满门槛、拿掉「允许」类按钮时按情形给出的提示文案。 */
export const part = {
  "approval_clipped.rotate_portrait": "看不全原文，请竖过来再批，或回终端批",
  "approval_clipped.hide_keyboard": "看不全原文，请收起键盘再批，或回终端批",
  "approval_clipped.hide_keyboard_and_rotate":
    "看不全原文，请收起键盘、竖过来再批，或回终端批",
  "approval_clipped.taller_window": "看不全原文，请把窗口拉高，或回终端批",
  "approval_clipped.terminal_only": "看不全原文，请回终端批",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly approval_clipped: typeof part;
  }
}
