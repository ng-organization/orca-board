import type { Linter } from "eslint";

const RESTRICTED_BROWSER_STORAGE_GLOBALS = [
  "localStorage",
  "sessionStorage",
] as const;

const RESTRICTED_STORAGE_NAME_REGEX = "/^(localStorage|sessionStorage)$/";

const RESTRICTED_REFLECTION_TARGETS = [
  { object: "Reflect", property: "get" },
  { object: "Object", property: "getOwnPropertyDescriptor" },
] as const;

const RESTRICTED_BROWSER_STORAGE_MESSAGE =
  "请统一使用 apps/board/src/shared/shell/safe-storage.ts 安全读写浏览器存储，不要直接访问 localStorage / sessionStorage（见工单 #944）。";

function staticStorageKeySelectors(
  nodePrefix: string,
  keyField: "property" | "key" | "arguments.1",
): readonly string[] {
  return [
    `${nodePrefix}[${keyField}.type="Literal"][${keyField}.value=${RESTRICTED_STORAGE_NAME_REGEX}]`,
    `${nodePrefix}[${keyField}.type="TemplateLiteral"][${keyField}.expressions.length=0][${keyField}.quasis.length=1][${keyField}.quasis.0.value.cooked=${RESTRICTED_STORAGE_NAME_REGEX}]`,
  ];
}

const RESTRICTED_BROWSER_STORAGE_SYNTAX_SELECTORS: readonly string[] = [
  `MemberExpression[computed=false][property.type="Identifier"][property.name=${RESTRICTED_STORAGE_NAME_REGEX}]`,
  ...staticStorageKeySelectors("MemberExpression[computed=true]", "property"),
  `ObjectPattern > Property[computed=false][key.type="Identifier"][key.name=${RESTRICTED_STORAGE_NAME_REGEX}]`,
  ...staticStorageKeySelectors("ObjectPattern > Property", "key"),
  ...RESTRICTED_REFLECTION_TARGETS.flatMap(({ object, property }) =>
    staticStorageKeySelectors(
      `CallExpression[callee.type="MemberExpression"][callee.computed=false][callee.object.type="Identifier"][callee.object.name="${object}"][callee.property.type="Identifier"][callee.property.name="${property}"]`,
      "arguments.1",
    ),
  ),
];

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
      "no-restricted-syntax": [
        "error",
        ...RESTRICTED_BROWSER_STORAGE_SYNTAX_SELECTORS.map((selector) => ({
          selector,
          message: RESTRICTED_BROWSER_STORAGE_MESSAGE,
        })),
      ],
    },
  };
}
