import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/draft_restore.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "draft_restore.dropped_images": {
    one: "{count} image still uploading was not kept; please add again",
    other: "{count} images still uploading were not kept; please add again",
  },
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly draft_restore: typeof part;
  }
}
