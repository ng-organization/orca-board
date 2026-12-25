// #1838 验收预写：自写 ESLint 规则测试必须通过共用夹具 tools/testing/fixtures/rule-tester.ts 核对来历与报错教的写法。
//
// 约定的共用夹具接口（实现照这个来，全部从 tools/testing/fixtures/rule-tester.ts 导出）：
// 1. runOrcaRuleTest<MessageIds extends string, Options extends readonly unknown[] = []>(spec: OrcaRuleTestSpec<MessageIds, Options>): void
//    - spec.ruleName: 非空规则名（如 "no-direct-json-parse"）；若 spec.rule.meta.docs?.url 含 "#<片段>"，片段须与 ruleName 一致。
//    - spec.rule: createOrcaRule 产出的 TSESLint.RuleModule<MessageIds, Options>。
//    - spec.origin: 规则来历。只接受两种：
//      (a) 含具体工单号 `#<正整数>` 的非空字符串（匹配 /(?:^|[^A-Za-z0-9_])#[1-9]\d*(?![0-9])/u，可附带出过什么事的说明）；
//      (b) 精确等于 `"没查到来历"`。
//      空串、纯空白、不含 `#<正整数>` 的普通文字（如 "ADR 0012"）、"#0" 一律同步抛错。
//    - spec.taught: Readonly<Record<MessageIds, readonly TaughtPattern[]>>，按 rule.meta.messages 的每个 messageId 登记报错教的写法：
//      * 键集合必须与 Object.keys(spec.rule.meta.messages) 完全一致（不漏、不多，且规则至少有 1 个 messageId）；
//      * 每个 messageId 对应的数组至少有 1 项，且同一 messageId 下不得重复登记完全相同的 (inMessage, inValid)；
//      * TaughtPattern.inMessage: trim 后非空，且作为子串原样出现在 spec.rule.meta.messages[messageId] 中；
//      * TaughtPattern.inValid: trim 后非空，且作为子串出现在至少一条 spec.valid 用例的文本（string 用例取自身，对象用例若带 filename 取 `${filename}\n${code}`，否则取 code）中。
//    - spec.valid / spec.invalid: 均须非空；校验通过后交给 new RuleTester(spec.ruleTesterConfig).run(spec.ruleName, spec.rule, { valid, invalid }) 真跑。
//    - spec.ruleTesterConfig?: 可选的 RuleTesterConfig（供需要类型服务的规则传入 languageOptions 等配置）。
// 2. checkOrcaRuleTests(eslintRulesDir?: string): OrcaRuleAuditResult
//    - 默认扫描仓库 tools/eslint-rules 目录；
//    - discoveredRules: 非测试 .ts 文件中 createOrcaRule({ name: "<规则名>", ... }) 的静态规则名，并上根 index.ts 中 rules 对象字面量登记的键名（去重后按码元顺序排）；
//    - rawRuleTesterFiles: 目录下任何 *.test.ts 直接出现 `new RuleTester(...)` 的相对路径（相对于 eslintRulesDir，按码元顺序排）；
//    - unmanagedRules: discoveredRules 中未在任何 *.test.ts 模块顶层语句直接调用（从 rule-tester.ts 导入的，支持别名导入，不认藏在函数/分支里的未执行调用或本文件自造同名函数）
//      `runOrcaRuleTest({ ruleName: "<规则名>" | TOP_LEVEL_CONST, ... })` 的规则名（按码元顺序排）。
// 3. 保留原有 createRuleTester() 导出，供同一测试文件内补充额外的不变量反例批次使用。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  RuleTester,
  type InvalidTestCase,
  type RuleTesterConfig,
  type ValidTestCase,
} from "@typescript-eslint/rule-tester";
import { AST_NODE_TYPES, type TSESLint } from "@typescript-eslint/utils";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createOrcaRule } from "../../eslint-rules/core/rule-creator.ts";
import * as ruleTesterModule from "./rule-tester.ts";

interface TaughtPattern {
  readonly inMessage: string;
  readonly inValid: string;
}

interface OrcaRuleTestSpec<
  MessageIds extends string,
  Options extends readonly unknown[] = [],
> {
  readonly ruleName: string;
  readonly rule: TSESLint.RuleModule<MessageIds, Options>;
  readonly origin: string;
  readonly taught: Readonly<Record<MessageIds, readonly TaughtPattern[]>>;
  readonly valid: readonly (string | ValidTestCase<Options>)[];
  readonly invalid: readonly InvalidTestCase<MessageIds, Options>[];
  readonly ruleTesterConfig?: RuleTesterConfig;
}

const OrcaRuleAuditResultSchema = z.object({
  discoveredRules: z.array(z.string()),
  unmanagedRules: z.array(z.string()),
  rawRuleTesterFiles: z.array(z.string()),
});

type OrcaRuleAuditResult = z.infer<typeof OrcaRuleAuditResultSchema>;
type DemoMessageId = "noUnsafeParse";
type DualMessageId = "badCall" | "badImport";

const createdRuleFixtureDirs = new Set<string>();

afterEach(() => {
  for (const dir of createdRuleFixtureDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  createdRuleFixtureDirs.clear();
});

function getFixtureExport(exportName: string): unknown {
  const mod: object = ruleTesterModule;
  return Reflect.get(mod, exportName);
}

const demoRule = createOrcaRule<[], DemoMessageId>({
  name: "no-unsafe-parse",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: { description: "示例规则：禁止直接调 unsafeParse" },
    schema: [],
    messages: {
      noUnsafeParse:
        "禁止直接调 unsafeParse(raw)。请改用 safeParse(raw, schema)，或把文件放进 legacy-allow/ 目录。",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (context.filename.replaceAll("\\", "/").includes("legacy-allow/")) {
          return;
        }
        if (node.callee.type === AST_NODE_TYPES.Identifier && node.callee.name === "unsafeParse") {
          context.report({ node, messageId: "noUnsafeParse" });
        }
      },
    };
  },
});

const dualMessageRule = createOrcaRule<[], DualMessageId>({
  name: "no-dual-hazard",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: { description: "示例双报错规则" },
    schema: [],
    messages: {
      badCall: "禁止调 rawExec()。请改用 safeExec()。",
      badImport: "禁止直接引 raw-pkg。请改引 @orca-board/contract。",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (node.callee.type === AST_NODE_TYPES.Identifier && node.callee.name === "rawExec") {
          context.report({ node, messageId: "badCall" });
        }
      },
      ImportDeclaration(node) {
        if (node.source.value === "raw-pkg") {
          context.report({ node, messageId: "badImport" });
        }
      },
    };
  },
});

const selfContradictingRule = createOrcaRule<[], "noRawRun">({
  name: "no-self-contradicting-run",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: { description: "报错教的写法自己也拦的坏规则" },
    schema: [],
    messages: {
      noRawRun: "禁止调 rawRun()。请改用 safeRun()。",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type === AST_NODE_TYPES.Identifier &&
          (node.callee.name === "rawRun" || node.callee.name === "safeRun")
        ) {
          context.report({ node, messageId: "noRawRun" });
        }
      },
    };
  },
});

function buildDemoSpec(
  overrides?: Partial<OrcaRuleTestSpec<DemoMessageId>>,
): OrcaRuleTestSpec<DemoMessageId> {
  return {
    ruleName: "no-unsafe-parse",
    rule: demoRule,
    origin: "#1838：自写规则测试写明来历并核对报错教的写法",
    taught: {
      noUnsafeParse: [
        { inMessage: "safeParse(raw, schema)", inValid: "safeParse(" },
        { inMessage: "legacy-allow/", inValid: "legacy-allow/" },
      ],
    },
    valid: [
      "safeParse(raw, schema);",
      { filename: "legacy-allow/old.ts", code: "unsafeParse(raw);" },
    ],
    invalid: [
      { code: "unsafeParse(raw);", errors: [{ messageId: "noUnsafeParse" }] },
    ],
    ...overrides,
  };
}

function withSyncRuleTesterHooks(action: () => void): void {
  const prevDescribe = RuleTester.describe;
  const prevIt = RuleTester.it;
  const prevAfterAll = RuleTester.afterAll;
  RuleTester.describe = (suiteTitle, callback) => {
    if (suiteTitle.length >= 0) callback();
  };
  RuleTester.it = (caseTitle, callback) => {
    if (caseTitle.length >= 0) callback();
  };
  RuleTester.afterAll = (callback) => {
    callback();
  };
  try {
    action();
  } finally {
    RuleTester.describe = prevDescribe;
    RuleTester.it = prevIt;
    RuleTester.afterAll = prevAfterAll;
  }
}

/**
 * 在单条 it(...) 内把 RuleTester 的框架钩子临时切为同步立即执行，
 * 以便直接验证 runOrcaRuleTest 对正反规格的放行与抛错；未实现导出时退回旧 createRuleTester().run，
 * 使负面断言落在具体的业务 expect(...).toThrow() 上而非准备阶段崩掉。
 */
function runSyncWithFixture<MessageIds extends string>(
  spec: OrcaRuleTestSpec<MessageIds>,
): void {
  withSyncRuleTesterHooks(() => {
    const candidate = getFixtureExport("runOrcaRuleTest");
    if (typeof candidate === "function") {
      Reflect.apply(candidate, undefined, [spec]);
      return;
    }
    ruleTesterModule.createRuleTester().run(spec.ruleName, spec.rule, {
      valid: [...spec.valid],
      invalid: [...spec.invalid],
    });
  });
}

function runRawSpecSync(rawSpec: Readonly<Record<string, unknown>>): void {
  withSyncRuleTesterHooks(() => {
    const candidate = getFixtureExport("runOrcaRuleTest");
    if (typeof candidate === "function") {
      Reflect.apply(candidate, undefined, [rawSpec]);
    }
  });
}

function invokeCheckOrcaRuleTests(eslintRulesDir?: string): OrcaRuleAuditResult {
  const candidate = getFixtureExport("checkOrcaRuleTests");
  if (typeof candidate !== "function") {
    return { discoveredRules: [], unmanagedRules: [], rawRuleTesterFiles: [] };
  }
  const args = eslintRulesDir === undefined ? [] : [eslintRulesDir];
  const raw: unknown = Reflect.apply(candidate, undefined, args);
  return OrcaRuleAuditResultSchema.parse(raw);
}

function createTempRulesDir(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "orca-rule-fixture-audit-"));
  createdRuleFixtureDirs.add(root);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(root, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
  return root;
}

function makeFakeRuleSource(ruleName: string): string {
  return [
    'import { createOrcaRule } from "../core/rule-creator.ts";',
    `export const sampleRule = createOrcaRule<[], "forbidden">({`,
    `  name: "${ruleName}",`,
    '  meta: { type: "problem", defaultOptions: [], docs: { description: "d" }, schema: [], messages: { forbidden: "请改用 ok()" } },',
    "  create() { return {}; },",
    "});",
    "",
  ].join("\n");
}

it.each([
  ["空字符串", ""],
  ["纯空白", "   \n\t  "],
  ["只写 ADR 不写单号", "ADR 0012"],
  ["只写口头说明不带单号", "以前测试超时出过事"],
  ["半截没查到", "没查到"],
  ["没查到来历后面夹别的字", "没查到来历（待查）"],
  ["零号单", "#0"],
  ["前导零单号", "#012"],
  ["井号后非数字", "#abc"],
  ["没带井号的数字", "Issue 59"],
])(
  "第 1、5 条（永远成立——无合法来历必红，%s）：origin=%j 时 runOrcaRuleTest 同步抛错",
  (label, badOrigin) => {
    expect(() => {
      runSyncWithFixture(buildDemoSpec({ origin: badOrigin }));
    }, `不合法来历（${label}）未被共用夹具拦下`).toThrow();
  },
);

it.each([
  ["精确写「没查到来历」", "没查到来历"],
  ["单个单号", "#59"],
  ["单号加事故简述", "#194：约定散落多处导致后台与 CLI 路径分歧"],
  ["多个关联单号", "PR #50、#53 -> #59：测试冷启动整仓类型服务超时"],
])(
  "第 5 条（合法来历放行，%s）：origin=%j 且支持 ruleTesterConfig 时正常跑通",
  (label, goodOrigin) => {
    expect(
      typeof getFixtureExport("runOrcaRuleTest"),
      `rule-tester.ts 尚未导出 runOrcaRuleTest（${label}）`,
    ).toBe("function");
    expect(() => {
      runSyncWithFixture(
        buildDemoSpec({
          origin: goodOrigin,
          ruleTesterConfig: {
            languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
          },
        }),
      );
    }).not.toThrow();
  },
);

it.each([
  [
    "缺第一种教的写法（safeParse）",
    [{ filename: "legacy-allow/old.ts", code: "unsafeParse(raw);" }],
  ],
  [
    "缺第二种教的写法（legacy-allow/ 目录放行）",
    ["safeParse(raw, schema);"],
  ],
  [
    "报错教的两种写法全都没进 valid",
    ["unrelatedAllowedCall();"],
  ],
])(
  "第 2、3 条（永远成立——报错教的写法没进 valid 必红）：%s",
  (scenario, incompleteValid) => {
    expect(() => {
      runSyncWithFixture(buildDemoSpec({ valid: incompleteValid }));
    }, scenario).toThrow();
  },
);

it("第 2、3 条（防止绕过登记）：漏 messageId、多未知 messageId、空登记、inMessage 不在报错原文中、空白片段、重复登记、ruleName 冒名或空反例一律变红", () => {
  const missingSecondMsgTaught: Record<string, readonly TaughtPattern[]> = {
    badCall: [{ inMessage: "safeExec()", inValid: "safeExec(" }],
  };
  const extraUnknownMsgTaught: Record<string, readonly TaughtPattern[]> = {
    noUnsafeParse: [
      { inMessage: "safeParse(raw, schema)", inValid: "safeParse(" },
      { inMessage: "legacy-allow/", inValid: "legacy-allow/" },
    ],
    ghostMessageId: [{ inMessage: "safeParse", inValid: "safeParse(" }],
  };

  const bypassCases: readonly { readonly name: string; readonly run: () => void }[] = [
    {
      name: "漏登记第二个 messageId",
      run: () => {
        runRawSpecSync({
          ruleName: "no-dual-hazard",
          rule: dualMessageRule,
          origin: "#1838",
          taught: missingSecondMsgTaught,
          valid: ["safeExec();", 'import { x } from "@orca-board/contract";'],
          invalid: [{ code: "rawExec();", errors: [{ messageId: "badCall" }] }],
        });
      },
    },
    {
      name: "多登记规则里不存在的 messageId",
      run: () => {
        runRawSpecSync({
          ...buildDemoSpec(),
          taught: extraUnknownMsgTaught,
        });
      },
    },
    {
      name: "messageId 登记为空数组",
      run: () => {
        runSyncWithFixture(buildDemoSpec({ taught: { noUnsafeParse: [] } }));
      },
    },
    {
      name: "inMessage 不是对应报错原文的子串",
      run: () => {
        runSyncWithFixture(
          buildDemoSpec({
            taught: {
              noUnsafeParse: [{ inMessage: "报错里根本没写过的话", inValid: "safeParse(" }],
            },
          }),
        );
      },
    },
    {
      name: "inMessage 只有空白字符",
      run: () => {
        runSyncWithFixture(
          buildDemoSpec({
            taught: {
              noUnsafeParse: [{ inMessage: " ", inValid: "safeParse(" }],
            },
          }),
        );
      },
    },
    {
      name: "inValid 只有空白字符",
      run: () => {
        runSyncWithFixture(
          buildDemoSpec({
            taught: {
              noUnsafeParse: [{ inMessage: "safeParse(raw, schema)", inValid: " " }],
            },
          }),
        );
      },
    },
    {
      name: "同一 messageId 下重复登记完全相同的 (inMessage, inValid)",
      run: () => {
        runSyncWithFixture(
          buildDemoSpec({
            taught: {
              noUnsafeParse: [
                { inMessage: "safeParse(raw, schema)", inValid: "safeParse(" },
                { inMessage: "safeParse(raw, schema)", inValid: "safeParse(" },
              ],
            },
          }),
        );
      },
    },
    {
      name: "ruleName 与 createOrcaRule 登记的规则名不一致",
      run: () => {
        runSyncWithFixture(buildDemoSpec({ ruleName: "no-impersonated-name" }));
      },
    },
    {
      name: "valid 正例为空数组",
      run: () => {
        runSyncWithFixture(buildDemoSpec({ valid: [] }));
      },
    },
    {
      name: "invalid 反例为空数组",
      run: () => {
        runSyncWithFixture(buildDemoSpec({ invalid: [] }));
      },
    },
  ];

  for (const item of bypassCases) {
    expect(item.run, `绕过场景「${item.name}」未被共用夹具拦下`).toThrow();
  }
});

it("第 2、3 条（报错教的写法自己要过得了）：教的写法进了 valid 但规则自己把它拦下时，共用夹具真跑 RuleTester 变红", () => {
  expect(
    typeof getFixtureExport("runOrcaRuleTest"),
    "rule-tester.ts 尚未导出 runOrcaRuleTest",
  ).toBe("function");
  expect(() => {
    runSyncWithFixture({
      ruleName: "no-self-contradicting-run",
      rule: selfContradictingRule,
      origin: "#1838",
      taught: {
        noRawRun: [{ inMessage: "safeRun()", inValid: "safeRun(" }],
      },
      valid: ["safeRun();"],
      invalid: [{ code: "rawRun();", errors: [{ messageId: "noRawRun" }] }],
    });
  }, "规则拦了自己报错里教的 safeRun()，共用夹具必须变红").toThrow();
});

it("第 4 条（真仓库守卫）：tools/eslint-rules/ 下全部自写规则都必须在顶层走 runOrcaRuleTest，且不私自 new RuleTester", () => {
  const audit = invokeCheckOrcaRuleTests();
  expect(audit.discoveredRules.length, "未扫出仓库 tools/eslint-rules/ 下的自写规则").toBeGreaterThanOrEqual(14);
  expect(audit.discoveredRules).toContain("no-swallowed-error");
  expect(audit.unmanagedRules, `以下自写规则尚未在顶层走 runOrcaRuleTest：${audit.unmanagedRules.join("、")}`).toEqual([]);
  expect(audit.rawRuleTesterFiles, `以下规则测试仍直接 new RuleTester：${audit.rawRuleTesterFiles.join("、")}`).toEqual([]);
});

it("第 3、4 条（埋错必红——新加规则没走共用夹具）：全走夹具时放过；没写测试、改走 createRuleTester / new RuleTester、藏进未调用函数、本文件伪造同名函数或只在 index.ts 登记均逐条抓出", () => {
  const cleanDir = createTempRulesDir({
    "good/no-good-literal.ts": makeFakeRuleSource("no-good-literal"),
    "good/no-good-literal.test.ts": [
      'import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";',
      'import { sampleRule } from "./no-good-literal.ts";',
      'runOrcaRuleTest({ ruleName: "no-good-literal", rule: sampleRule, origin: "#1838", taught: { forbidden: [{ inMessage: "ok()", inValid: "ok()" }] }, valid: ["ok();"], invalid: [] });',
      "",
    ].join("\n"),
    "good/no-good-const.ts": makeFakeRuleSource("no-good-const"),
    "good/no-good-const.test.ts": [
      'import { createRuleTester, runOrcaRuleTest as verifyOrcaRule } from "../../testing/fixtures/rule-tester.ts";',
      'import { sampleRule } from "./no-good-const.ts";',
      'const RULE_NAME = "no-good-const";',
      'verifyOrcaRule({ ruleName: RULE_NAME, rule: sampleRule, origin: "没查到来历", taught: { forbidden: [{ inMessage: "ok()", inValid: "ok()" }] }, valid: ["ok();"], invalid: [] });',
      'createRuleTester().run("no-good-const：补充反例批次", sampleRule, { valid: [], invalid: [] });',
      "",
    ].join("\n"),
  });

  expect(invokeCheckOrcaRuleTests(cleanDir)).toEqual({
    discoveredRules: ["no-good-const", "no-good-literal"],
    unmanagedRules: [],
    rawRuleTesterFiles: [],
  });

  const mixedDir = createTempRulesDir({
    "index.ts": [
      'import { sampleRule } from "./good/no-good-literal.ts";',
      "export const plugin = { rules: { \"no-good-literal\": sampleRule, \"no-index-only\": sampleRule } };",
      "",
    ].join("\n"),
    "good/no-good-literal.ts": makeFakeRuleSource("no-good-literal"),
    "good/no-good-literal.test.ts": [
      'import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";',
      'import { sampleRule } from "./no-good-literal.ts";',
      'runOrcaRuleTest({ ruleName: "no-good-literal", rule: sampleRule, origin: "#1838", taught: { forbidden: [{ inMessage: "ok()", inValid: "ok()" }] }, valid: ["ok();"], invalid: [] });',
      "",
    ].join("\n"),
    "bad/no-untested.ts": makeFakeRuleSource("no-untested"),
    "bad/no-legacy-tester.ts": makeFakeRuleSource("no-legacy-tester"),
    "bad/no-legacy-tester.test.ts": [
      'import { createRuleTester } from "../../testing/fixtures/rule-tester.ts";',
      'import { sampleRule } from "./no-legacy-tester.ts";',
      'createRuleTester().run("no-legacy-tester", sampleRule, { valid: ["ok();"], invalid: [] });',
      "",
    ].join("\n"),
    "bad/no-raw-tester.ts": makeFakeRuleSource("no-raw-tester"),
    "bad/no-raw-tester.test.ts": [
      'import { RuleTester } from "@typescript-eslint/rule-tester";',
      'import { sampleRule } from "./no-raw-tester.ts";',
      'new RuleTester().run("no-raw-tester", sampleRule, { valid: ["ok();"], invalid: [] });',
      "",
    ].join("\n"),
    "bad/no-hidden-in-fn.ts": makeFakeRuleSource("no-hidden-in-fn"),
    "bad/no-hidden-in-fn.test.ts": [
      'import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";',
      'import { sampleRule } from "./no-hidden-in-fn.ts";',
      "export function neverCalled(): void {",
      '  runOrcaRuleTest({ ruleName: "no-hidden-in-fn", rule: sampleRule, origin: "#1838", taught: { forbidden: [{ inMessage: "ok()", inValid: "ok()" }] }, valid: ["ok();"], invalid: [] });',
      "}",
      "",
    ].join("\n"),
    "bad/no-fake-local-helper.ts": makeFakeRuleSource("no-fake-local-helper"),
    "bad/no-fake-local-helper.test.ts": [
      "function runOrcaRuleTest(spec: unknown): void { void spec; }",
      'runOrcaRuleTest({ ruleName: "no-fake-local-helper" });',
      "",
    ].join("\n"),
  });

  expect(invokeCheckOrcaRuleTests(mixedDir)).toEqual({
    discoveredRules: [
      "no-fake-local-helper",
      "no-good-literal",
      "no-hidden-in-fn",
      "no-index-only",
      "no-legacy-tester",
      "no-raw-tester",
      "no-untested",
    ],
    unmanagedRules: [
      "no-fake-local-helper",
      "no-hidden-in-fn",
      "no-index-only",
      "no-legacy-tester",
      "no-raw-tester",
      "no-untested",
    ],
    rawRuleTesterFiles: ["bad/no-raw-tester.test.ts"],
  });
});
