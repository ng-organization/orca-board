import { noMockOwnModulesRule } from "./no-mock-own-modules.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

runOrcaRuleTest({
  ruleName: "no-mock-own-modules",
  rule: noMockOwnModulesRule,
  origin: "#46：建这批规则的单",
  taught: {
    noMockOwnModule: [
      { inMessage: "直接测试模块公开接口", inValid: "checkLayout(fakeSource);" },
      { inMessage: "通过参数注入轻量内存替身（Fake）", inValid: "const fakeSource = { read: async () => 'ok' };" },
      { inMessage: "仅替换外部依赖", inValid: 'vi.mock("node:fs");' },
    ],
    noDynamicMockTarget: [
      { inMessage: "改为依赖注入", inValid: "const fakeSource = { read: async () => 'ok' }; checkLayout(fakeSource);" },
      { inMessage: "仅对明确的外部包字面量使用", inValid: 'vi.mock("node:fs");' },
    ],
  },
  valid: [
    'vi.mock("node:fs");',
    'vi.doMock("node:child_process", () => ({ spawn: fakeSpawn }));',
    "const fakeSource = { read: async () => 'ok' }; checkLayout(fakeSource);",
  ],
  invalid: [
    {
      code: 'vi.mock("./parse-json.ts");',
      errors: [{ messageId: "noMockOwnModule" }],
    },
    {
      code: 'vi.doMock("../service/runner.ts", () => ({}));',
      errors: [{ messageId: "noMockOwnModule" }],
    },
    {
      code: 'vi.mock("@orca-board/contract");',
      errors: [{ messageId: "noMockOwnModule" }],
    },
    {
      code: 'vi.mock(import("./local-module.ts"));',
      errors: [{ messageId: "noMockOwnModule" }],
    },
    {
      code: 'vi.unmock("./local-module.ts");',
      errors: [{ messageId: "noMockOwnModule" }],
    },
    {
      code: 'vi.mock("apps/server/src/index.ts");',
      errors: [{ messageId: "noMockOwnModule" }],
    },
    {
      code: 'jest.mock("./helper.ts");',
      errors: [{ messageId: "noMockOwnModule" }],
    },
    {
      code: "const mod = './helper.ts'; vi.mock(mod);",
      errors: [{ messageId: "noDynamicMockTarget" }],
    },
  ],
});
