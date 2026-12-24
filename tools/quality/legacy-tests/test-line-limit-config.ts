import type { Linter } from "eslint";

/** 测试文件放宽到 500 行，让同一功能的用例并进一个文件；夹具和业务源码仍是 300 行。 */
export const TEST_LINE_LIMIT_CONFIG: Linter.Config = {
  files: ["**/*.test.{ts,tsx}"],
  rules: {
    "max-lines": ["error", { max: 500, skipBlankLines: true, skipComments: true }],
  },
};
