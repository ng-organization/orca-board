import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";
import { noChineseInSourceRule } from "./no-chinese-in-source.ts";

runOrcaRuleTest({
  ruleName: "no-chinese-in-source",
  rule: noChineseInSourceRule,
  origin: "#47：建中英文两套词典时加的规则",
  taught: {
    noChineseInSource: [
      { inMessage: "packages/i18n/zh-CN/", inValid: "packages/i18n/zh-CN/" },
      { inMessage: "packages/i18n/en/", inValid: "packages/i18n/en/" },
      { inMessage: "@orca-board/i18n", inValid: "@orca-board/i18n" },
    ],
  },
  valid: [
    'export const method = "POST";',
    "export const template = `status: ${code}`;",
    "// 注释里的中文说明允许保留",
    "/* 块注释里的中文说明允许保留 */",
    {
      code: "export function View() { return <button>{label}</button>; }",
      languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    },
    {
      filename: "packages/i18n/zh-CN/common.ts",
      code: 'export const common = { ok: "确定" };',
    },
    {
      filename: "packages/i18n/en/common.ts",
      code: 'export const common = { ok: "OK" };',
    },
    {
      code: 'import { translate } from "@orca-board/i18n"; export function View() { return <button>{translate("common.ok")}</button>; }',
      languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    },
  ],
  invalid: [
    {
      code: 'export const tip = "连接已断开";',
      errors: [{ messageId: "noChineseInSource" }],
    },
    {
      code: "export const summary = `共 ${count} 个问题`;",
      errors: [{ messageId: "noChineseInSource" }],
    },
    {
      code: "export function View() { return <button>确定</button>; }",
      languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
      errors: [{ messageId: "noChineseInSource" }],
    },
    {
      code: 'export function View() { return <input placeholder="搜索项目" />; }',
      languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
      errors: [{ messageId: "noChineseInSource" }],
    },
  ],
});
