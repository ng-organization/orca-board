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
  // 任意对象上的点访问与可选链访问（覆盖 globalThis.window.localStorage、document.defaultView?.localStorage、top?.localStorage、w.localStorage 等）
  `MemberExpression[computed=false][property.type="Identifier"][property.name=${RESTRICTED_STORAGE_NAME_REGEX}]`,
  // 任意对象上的字面量或无插值模板字面量方括号访问
  ...staticStorageKeySelectors("MemberExpression[computed=true]", "property"),
  // 解构提取（限定在 ObjectPattern 内，避免误报普通对象字面量或 TS 接口/类型属性；不限 computed 以同时拦住 { "localStorage": ls } 和 { ["localStorage"]: ls }）
  `ObjectPattern > Property[computed=false][key.type="Identifier"][key.name=${RESTRICTED_STORAGE_NAME_REGEX}]`,
  ...staticStorageKeySelectors("ObjectPattern > Property", "key"),
  // Reflect.get / Object.getOwnPropertyDescriptor 读取存储属性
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
