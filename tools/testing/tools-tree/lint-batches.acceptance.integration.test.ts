// #845 验收预写（集成测试，进程内加载真实 eslint.config.ts，只算配置、不建 TypeScript 程序）：
// AC2：eslint.config.ts 未放宽或关闭规则。按仓库各区域的代表文件算出最终生效配置，
// 核对 eslint.config.ts 里显式写的规则（含取值）、类型感知预设里的代表规则仍是 error，
// 且 noInlineConfig、reportUnusedDisableDirectives、projectService 不变。
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { ESLint, type Linter } from "eslint";
import { beforeAll, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const repoRequire = createRequire(import.meta.url);
const ERROR = 2;

const BASE_RULES = [
  "@typescript-eslint/no-explicit-any",
  "@typescript-eslint/consistent-type-assertions",
  "@typescript-eslint/no-floating-promises",
  "@typescript-eslint/no-misused-promises",
  "@typescript-eslint/ban-ts-comment",
  "@typescript-eslint/no-unused-vars",
  "@typescript-eslint/switch-exhaustiveness-check",
  "@typescript-eslint/strict-boolean-expressions",
  "@typescript-eslint/no-shadow",
  "eqeqeq",
  "@typescript-eslint/explicit-module-boundary-types",
  "sonarjs/cognitive-complexity",
  "max-depth",
  "orca/no-swallowed-error",
  "orca/no-direct-json-parse",
  "orca/no-coverage-ignore-comment",
  "orca/no-todo-comment",
  "@typescript-eslint/no-unsafe-assignment",
  "@typescript-eslint/no-unsafe-member-access",
  "@typescript-eslint/no-unsafe-call",
  "@typescript-eslint/no-unsafe-return",
  "@typescript-eslint/no-unnecessary-condition",
  "@typescript-eslint/restrict-template-expressions",
  "@typescript-eslint/await-thenable",
  "@typescript-eslint/no-non-null-assertion",
] as const;

const AREA_RULES: readonly { readonly file: string; readonly rules: readonly string[] }[] = [
  { file: "tools/quality/lint-probe.ts", rules: [...BASE_RULES, "orca/no-duplicated-conventions", "orca/no-unbounded-test-compile"] },
  {
    file: "apps/server/src/lint-probe.ts",
    rules: [...BASE_RULES, "orca/no-chinese-in-source", "orca/no-hardcoded-jsx-text", "no-restricted-globals", "no-restricted-properties"],
  },
  { file: "apps/cli/src/lint-probe.ts", rules: [...BASE_RULES, "orca/no-chinese-in-source", "orca/no-hardcoded-jsx-text"] },
  {
    file: "packages/contract/src/lint-probe.ts",
    rules: [...BASE_RULES, "orca/no-chinese-in-source", "no-restricted-globals", "no-restricted-properties"],
  },
  {
    file: "apps/board/src/lint-probe.tsx",
    rules: [...BASE_RULES, "react-hooks/rules-of-hooks", "react-hooks/exhaustive-deps", "better-tailwindcss/no-unknown-classes"],
  },
  {
    file: "tools/quality/lint-probe.test.ts",
    rules: [
      ...BASE_RULES,
      "vitest/no-disabled-tests",
      "vitest/no-focused-tests",
      "vitest/expect-expect",
      "vitest/no-conditional-expect",
      "orca/no-fixed-sleep-in-test",
      "orca/no-mock-own-modules",
      "orca/no-test-retry",
      "orca/no-test-timeout-override",
      "orca/no-heavy-ops-in-unit-test",
    ],
  },
  { file: "vitest.config.ts", rules: [...BASE_RULES, "orca/no-test-retry"] },
];

const EXTRA_PROBE_FILES = [
  "apps/server/src/testing/lint-probe-test-fixture.ts",
  "apps/board/src/lint-probe.test.tsx",
] as const;

const ALL_PROBE_FILES = [...AREA_RULES.map((area) => area.file), ...EXTRA_PROBE_FILES] as const;

const RULE_OPTIONS: Readonly<Record<string, unknown>> = {
  "@typescript-eslint/consistent-type-assertions": [ERROR, { assertionStyle: "never" }],
  "@typescript-eslint/no-floating-promises": [ERROR, { ignoreVoid: false }],
  "@typescript-eslint/strict-boolean-expressions": [
    ERROR,
    {
      allowString: false,
      allowNumber: false,
      allowNullableObject: false,
      allowNullableBoolean: false,
      allowNullableString: false,
      allowNullableNumber: false,
      allowAny: false,
    },
  ],
  eqeqeq: [ERROR, "always"],
  "sonarjs/cognitive-complexity": [ERROR, 15],
  "max-depth": [ERROR, 3],
};

let eslint: ESLint;

function isFlatConfigList(value: unknown): value is Linter.Config[] {
  return Array.isArray(value) && value.every((item) => typeof item === "object" && item !== null);
}

function loadRepoConfig(): Linter.Config[] {
  const loaded: unknown = repoRequire(join(REPO_ROOT, "eslint.config.ts"));
  const candidate: unknown = typeof loaded === "object" && loaded !== null && "default" in loaded ? loaded.default : loaded;
  if (!isFlatConfigList(candidate)) {
    throw new Error("eslint.config.ts 默认导出不是 Flat Config 数组");
  }
  return candidate;
}

function severityOf(entry: unknown): unknown {
  return Array.isArray(entry) ? entry[0] : entry;
}

async function configFor(file: string): Promise<Linter.Config> {
  const config: unknown = await eslint.calculateConfigForFile(join(REPO_ROOT, file));
  if (typeof config !== "object" || config === null) {
    throw new Error(`${file} 没有匹配到任何 ESLint 配置（被忽略或不在 eslint . 范围内）`);
  }
  return config;
}

beforeAll(() => {
  eslint = new ESLint({ cwd: REPO_ROOT, overrideConfigFile: true, baseConfig: loadRepoConfig() });
});

for (const area of AREA_RULES) {
  it(`AC2：${area.file} 上 eslint.config.ts 显式规则与类型感知代表规则仍是 error`, async () => {
    const rules = (await configFor(area.file)).rules ?? {};
    const loosened = area.rules.filter((rule) => severityOf(rules[rule]) !== ERROR);
    expect(loosened, "这些规则被关闭或降级").toEqual([]);
  });
}

it("AC2：关键规则的取值未放宽（复杂度 15、嵌套 3、布尔判断、断言写法等在全仓各区域一字不差）", async () => {
  const rules = (await configFor("tools/quality/lint-probe.ts")).rules ?? {};
  const actual = Object.fromEntries(Object.keys(RULE_OPTIONS).map((rule) => [rule, rules[rule]]));
  expect(actual).toEqual(RULE_OPTIONS);

  for (const file of ALL_PROBE_FILES) {
    const fileRules = (await configFor(file)).rules ?? {};
    expect(fileRules["sonarjs/cognitive-complexity"], file).toEqual([ERROR, 15]);
    expect(fileRules["max-depth"], file).toEqual([ERROR, 3]);
  }
});

it("#1832：业务源码、夹具与测试文件的最终生效配置均不再开启 max-lines 与 max-lines-per-function", async () => {
  const active: string[] = [];
  for (const file of ALL_PROBE_FILES) {
    const fileRules = (await configFor(file)).rules ?? {};
    for (const removedRule of ["max-lines", "max-lines-per-function"] as const) {
      const sev = severityOf(fileRules[removedRule]);
      if (sev !== undefined && sev !== 0 && sev !== "off") {
        active.push(`${file} -> ${removedRule}=${JSON.stringify(fileRules[removedRule])}`);
      }
    }
  }
  expect(active).toEqual([]);
});

it("AC2：禁行内注释开关、未用禁用注释报 error、类型服务 projectService 均未改", async () => {
  for (const file of ["tools/quality/lint-probe.ts", "apps/board/src/lint-probe.tsx", "packages/contract/src/lint-probe.ts"]) {
    const config = await configFor(file);
    expect(config.linterOptions, file).toMatchObject({ noInlineConfig: true, reportUnusedDisableDirectives: ERROR });
    expect(config.languageOptions?.["parserOptions"], file).toMatchObject({ projectService: true });
  }
});
