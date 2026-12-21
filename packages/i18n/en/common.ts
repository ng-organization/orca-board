import { defineTranslation } from "../src/types.ts";
import type { zhCnCommon } from "../zh-CN/common.ts";

export const enCommon = defineTranslation<typeof zhCnCommon>()({
  "common.neutral_project_name": "a project",
  "common.neutral_ai_name": "an AI",
});
