import { noCoverageIgnoreCommentRule } from "./no-coverage-ignore-comment.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

runOrcaRuleTest({
  ruleName: "no-coverage-ignore-comment",
  rule: noCoverageIgnoreCommentRule,
  origin: "#46：覆盖率忽略注释能绕过覆盖率门槛（实测过）",
  taught: {
    noCoverageIgnore: [
      { inMessage: "为对应分支补写测试", inValid: "if (cond) { work(); }" },
      { inMessage: "删除确实不可达的死代码", inValid: "export const x = 1;" },
    ],
  },
  valid: [
    "// 普通业务说明注释\nexport const x = 1;",
    "/* v8 引擎在 Node 26 上运行正常 */\nexport const y = 2;",
    'const text = "v8 ignore next";',
    "if (cond) { work(); }",
  ],
  invalid: [
    {
      code: "/* v8 ignore if -- @preserve */\nif (cond) { work(); }",
      errors: [{ messageId: "noCoverageIgnore" }],
    },
    {
      code: "// v8 ignore next\nexport const a = 1;",
      errors: [{ messageId: "noCoverageIgnore" }],
    },
    {
      code: "/* v8 ignore start */\nexport const b = 2;\n/* v8 ignore stop */",
      errors: [
        { messageId: "noCoverageIgnore" },
        { messageId: "noCoverageIgnore" },
      ],
    },
    {
      code: "/* istanbul ignore next */\nexport const c = 3;",
      errors: [{ messageId: "noCoverageIgnore" }],
    },
    {
      code: "// c8 ignore next 2\nexport const d = 4;",
      errors: [{ messageId: "noCoverageIgnore" }],
    },
    {
      code: "/* node:coverage disable */\nexport const e = 5;",
      errors: [{ messageId: "noCoverageIgnore" }],
    },
  ],
});
