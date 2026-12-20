import type { Linter } from "eslint";

const RESTRICTED_BROWSER_STORAGE_GLOBALS = [
  "localStorage",
  "sessionStorage",
] as const;

const GLOBAL_STORAGE_CONTAINERS = [
  "globalThis",
  "global",
  "window",
  "self",
] as const;

const RESTRICTED_BROWSER_STORAGE_MESSAGE =
  "请统一使用 apps/board/src/shared/shell/safe-storage.ts 安全读写浏览器存储，不要直接访问 localStorage / sessionStorage（见工单 #944）。";

export function createBoardStorageRestrictionConfig(
  testAndFixtureIgnores: readonly string[],
): Linter.Config {
  return {
    files: ["apps/board/**/*.{ts,tsx}"],
    ignores: [
      "apps/board/src/shared/shell/safe-storage.ts",
      ...testAndFixtureIgnores,
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        ...RESTRICTED_BROWSER_STORAGE_GLOBALS.map((name) => ({
          name,
          message: RESTRICTED_BROWSER_STORAGE_MESSAGE,
        })),
      ],
      "no-restricted-properties": [
        "error",
        ...GLOBAL_STORAGE_CONTAINERS.flatMap((object) =>
          RESTRICTED_BROWSER_STORAGE_GLOBALS.map((property) => ({
            object,
            property,
            message: RESTRICTED_BROWSER_STORAGE_MESSAGE,
          })),
        ),
      ],
    },
  };
}
