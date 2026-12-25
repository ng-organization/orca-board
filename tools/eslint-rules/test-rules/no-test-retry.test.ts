import { noTestRetryRule } from "./no-test-retry.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

runOrcaRuleTest({
  ruleName: "no-test-retry",
  rule: noTestRetryRule,
  origin: "#46：建这批规则的单（#59 又加强过）",
  taught: {
    noTestRetry: [
      { inMessage: "retry 必须为 0", inValid: "{ retry: 0 }" },
      { inMessage: "或不配置", inValid: 'it("works", () => { expect(1).toBe(1); });' },
    ],
  },
  valid: [
    'it("works", () => { expect(1).toBe(1); });',
    'it("explicit zero", { retry: 0 }, () => { expect(1).toBe(1); });',
    'describe("suite", { timeout: 5000 }, () => {});',
    {
      filename: "vitest.config.ts",
      code: "export default defineConfig({ test: { retry: 0 } });",
    },
    {
      filename: "vitest.config.ts",
      code: 'export default defineConfig({ test: { retry: 0, projects: [{ extends: true, test: { name: "unit", retry: 0 } }] } });',
    },
  ],
  invalid: [
    {
      code: 'it("flaky", { retry: 2 }, () => { expect(1).toBe(1); });',
      errors: [{ messageId: "noTestRetry" }],
    },
    {
      code: 'test("flaky", { retry: { count: 3 } }, () => { expect(1).toBe(1); });',
      errors: [{ messageId: "noTestRetry" }],
    },
    {
      code: 'describe("suite", { retry: 1 }, () => {});',
      errors: [{ messageId: "noTestRetry" }],
    },
    {
      code: 'it.concurrent("flaky", { retry: 2 }, () => {});',
      errors: [{ messageId: "noTestRetry" }],
    },
    {
      code: "vi.setConfig({ retry: 2 });",
      errors: [{ messageId: "noTestRetry" }],
    },
    {
      filename: "vitest.config.ts",
      code: "export default defineConfig({ test: { retry: 2 } });",
      errors: [{ messageId: "noTestRetry" }],
    },
    {
      filename: "vitest.config.ts",
      code: "export default defineConfig({ test: { retry: retries } });",
      errors: [{ messageId: "noTestRetry" }],
    },
    {
      filename: "vitest.config.ts",
      code: 'export default defineConfig({ test: { retry: 0, projects: [{ extends: true, test: { name: "e2e", retry: 2 } }] } });',
      errors: [{ messageId: "noTestRetry" }],
    },
  ],
});
