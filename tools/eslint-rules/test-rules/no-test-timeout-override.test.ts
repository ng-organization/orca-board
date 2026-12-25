import { noTestTimeoutOverrideRule } from "./no-test-timeout-override.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

runOrcaRuleTest({
  ruleName: "no-test-timeout-override",
  rule: noTestTimeoutOverrideRule,
  origin: "#59：测试超时分层统一管理，防止单条测试私自改长超时掩盖慢测试",
  taught: {
    noTestTimeoutOverride: [
      { inMessage: "vitest.config.ts 的三层 projects 统一限时", inValid: "vitest.config.ts" },
      { inMessage: "纯内存单元测试放 *.test.ts", inValid: "apps/server/src/sample.test.ts" },
      { inMessage: "轻量集成测试放 *.integration.test.ts", inValid: "apps/server/src/sample.integration.test.ts" },
      { inMessage: "真实外部进程端到端测试放 *.e2e.test.ts", inValid: "apps/server/src/sample.e2e.test.ts" },
    ],
  },
  valid: [
    'it("fast", () => { expect(1).toBe(1); });',
    'it("with retry zero", { retry: 0 }, () => { expect(1).toBe(1); });',
    'describe("suite", () => { beforeEach(() => {}); afterAll(() => {}); });',
    "vi.setConfig({ retry: 0 });",
    {
      filename: "apps/server/src/sample.test.ts",
      code: 'it("unit", () => { expect(1).toBe(1); });',
    },
    {
      filename: "apps/server/src/sample.integration.test.ts",
      code: 'it("integration", () => { expect(1).toBe(1); });',
    },
    {
      filename: "apps/server/src/sample.e2e.test.ts",
      code: 'it("e2e", () => { expect(1).toBe(1); });',
    },
    {
      filename: "vitest.config.ts",
      code: 'export default defineConfig({ test: { projects: [{ test: { name: "unit", testTimeout: 3_000 } }] } });',
    },
  ],
  invalid: [
    {
      code: 'it("slow", () => { expect(1).toBe(1); }, 30_000);',
      errors: [{ messageId: "noTestTimeoutOverride" }],
    },
    {
      code: 'it("slow", async () => { expect(1).toBe(1); }, E2E_TIMEOUT_MS);',
      errors: [{ messageId: "noTestTimeoutOverride" }],
    },
    {
      code: 'test("slow", { timeout: 15_000 }, () => { expect(1).toBe(1); });',
      errors: [{ messageId: "noTestTimeoutOverride" }],
    },
    {
      code: 'describe("suite", { timeout: 20_000 }, () => {});',
      errors: [{ messageId: "noTestTimeoutOverride" }],
    },
    {
      code: 'it.concurrent("slow", { timeout: 10_000 }, () => {});',
      errors: [{ messageId: "noTestTimeoutOverride" }],
    },
    {
      code: "beforeAll(async () => {}, 30_000);",
      errors: [{ messageId: "noTestTimeoutOverride" }],
    },
    {
      code: "beforeEach(async () => {}, CUSTOM_TIMEOUT);",
      errors: [{ messageId: "noTestTimeoutOverride" }],
    },
    {
      code: "vi.setConfig({ testTimeout: 30_000 });",
      errors: [{ messageId: "noTestTimeoutOverride" }],
    },
    {
      code: "vitest.setConfig({ hookTimeout: 20_000 });",
      errors: [{ messageId: "noTestTimeoutOverride" }],
    },
  ],
});
