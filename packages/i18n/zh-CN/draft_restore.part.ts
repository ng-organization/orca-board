import type {} from "../src/message-parts.ts";

/** 整页重开恢复未发草稿时的界面提示文字。 */
export const part = {
  "draft_restore.dropped_images": { other: "{count} 张未传完的图片未保留，请重新添加" },
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly draft_restore: typeof part;
  }
}
