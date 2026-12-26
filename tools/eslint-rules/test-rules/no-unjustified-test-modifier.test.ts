import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";
import { noUnjustifiedTestModifierRule } from "./no-unjustified-test-modifier.ts";

runOrcaRuleTest({
  ruleName: "no-unjustified-test-modifier",
  rule: noUnjustifiedTestModifierRule,
  origin: "#1667：禁止在 it/test/describe 上无理由使用 skipIf、runIf、todo、fails（含串接写法）",
  taught: {
    noUnjustifiedTestModifier: [
      { inMessage: "// test-guard-reason:", inValid: "// test-guard-reason: " },
    ],
  },
  valid: [
    'it("works", () => { expect(1).toBe(1); });',
    'test("works", () => { expect(1).toBe(1); });',
    'describe("suite", () => {});',
    'it.concurrent("works", () => {});',
    'it.each([1, 2])("case %i", (n) => { expect(n).toBeGreaterThan(0); });',
    'helper.skipIf(cond)("unrelated", () => {});',
    "obj.todo();",
    '// test-guard-reason: 仅 Linux 支持该系统调用\nit.skipIf(isMac)("linux only", () => {});',
    '// test-guard-reason: 仅在 macOS 本地环境运行\ntest.runIf(isMac)("mac only", () => {});',
    '// test-guard-reason: 等待上游契约字段落地\ndescribe.todo("pending suite");',
    '// test-guard-reason: 已知上游问题复现用例\nit.fails("known issue", () => {});',
    '// test-guard-reason: 仅 Linux 并发测试适用\nit.concurrent.skipIf(isMac)("chained allowed", () => {});',
    '// test-guard-reason: 已知上游问题复现用例\nit("options with reason", { fails: true }, () => {});',
    'it("reason above the option", {\n  // test-guard-reason: 已知上游问题复现用例\n  fails: true,\n}, () => {});',
    '// test-guard-reason: 仅在 macOS 上能跑\nit("conditional option with reason", { skip: !isMac }, () => {});',
    'it("option turned off", { fails: false }, () => {});',
  ],
  invalid: [
    {
      code: 'it.skipIf(cond)("skipped", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skipIf" } }],
    },
    {
      code: 'test.skipIf(cond)("skipped", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skipIf" } }],
    },
    {
      code: 'describe.skipIf(cond)("suite", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skipIf" } }],
    },
    {
      code: 'it.runIf(cond)("conditional", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "runIf" } }],
    },
    {
      code: 'test.runIf(cond)("conditional", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "runIf" } }],
    },
    {
      code: 'describe.runIf(cond)("suite", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "runIf" } }],
    },
    {
      code: 'it.todo("later");',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "todo" } }],
    },
    {
      code: 'test.todo("later");',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "todo" } }],
    },
    {
      code: 'describe.todo("suite");',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "todo" } }],
    },
    {
      code: 'it.fails("known bug", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "fails" } }],
    },
    {
      code: 'test.fails("known bug", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "fails" } }],
    },
    {
      code: 'describe.fails("suite", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "fails" } }],
    },
    {
      code: 'it.concurrent.skipIf(cond)("chained", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skipIf" } }],
    },
    {
      code: 'test.each([1]).fails("case %i", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "fails" } }],
    },
    {
      code: 'it["skipIf"](cond)("computed", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skipIf" } }],
    },
    {
      code: '// test-guard-reason:\nit.skipIf(cond)("empty reason", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skipIf" } }],
    },
    {
      code: '// test-guard-reason:   \ntest.todo("whitespace reason");',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "todo" } }],
    },
    {
      code: '// test-guard-reason:\ndescribe.runIf(cond)("empty reason", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "runIf" } }],
    },
    {
      code: '// test-guard-reason:   \nit.fails("whitespace reason", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "fails" } }],
    },
    {
      code: '// test-guard-reason: 跨了空行\n\nit.skipIf(cond)("gap line", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skipIf" } }],
    },
    {
      code: 'const x = 1; // test-guard-reason: 说的是这一行的 x\nit.skipIf(cond)("trailing comment", () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skipIf" } }],
    },
    {
      code: '// test-guard-reason: 说的是整组\ndescribe("suite", () =>\n  it.skipIf(cond)("inner", () => {}));',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skipIf" } }],
    },
    {
      code: 'it("options todo", { todo: true }, () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "todo" } }],
    },
    {
      code: 'it("options fails", { fails: true }, () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "fails" } }],
    },
    {
      code: 'it("conditional skip option", { skip: !isMac }, () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "skip" } }],
    },
    {
      code: 'it("conditional fails option", { fails: isMac }, () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "fails" } }],
    },
    {
      code: 'describe("conditional todo option", { todo: isMac }, () => {});',
      errors: [{ messageId: "noUnjustifiedTestModifier", data: { modifier: "todo" } }],
    },
  ],
});
