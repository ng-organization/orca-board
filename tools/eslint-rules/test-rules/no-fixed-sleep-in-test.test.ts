import { noFixedSleepInTestRule } from "./no-fixed-sleep-in-test.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

runOrcaRuleTest({
  ruleName: "no-fixed-sleep-in-test",
  rule: noFixedSleepInTestRule,
  origin: "#46：建这批规则的单",
  taught: {
    noFixedSleep: [
      { inMessage: "等待具体事件或 Promise 条件就绪", inValid: "await waitForEvent(emitter, 'ready');" },
      { inMessage: "vi.useFakeTimers() 配合 vi.advanceTimersByTime()", inValid: "vi.useFakeTimers(); vi.advanceTimersByTime(100);" },
      { inMessage: "// test-guard-reason:", inValid: "// test-guard-reason: " },
    ],
  },
  valid: [
    "vi.useFakeTimers(); vi.advanceTimersByTime(100);",
    "await Promise.resolve();",
    "await waitForEvent(emitter, 'ready');",
    "await page.getByText('ready').waitFor();",
    "await page.waitForLoadState('load');",
    "// test-guard-reason: 长按要真按住这么久\nawait page.waitForTimeout(400);",
    "const sleep = () => 'not-called-with-ms'; sleep();",
  ],
  invalid: [
    {
      code: "setTimeout(() => done(), 100);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "await new Promise((resolve) => setTimeout(resolve, 50));",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "globalThis.setTimeout(() => work(), 200);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "window.setInterval(() => poll(), 100);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: 'import { setTimeout } from "node:timers/promises";',
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: 'import { scheduler } from "timers/promises";',
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "await scheduler.wait(50);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "await sleep(100);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "await delay(20);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "await page.waitForTimeout(300);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "// test-guard-reason:   \nawait page.waitForTimeout(300);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "// test-guard-reason: 理由只放行页面对象上的等待\nawait sleep(100);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "// test-guard-reason: 理由只放行页面对象上的等待\nsetTimeout(() => done(), 100);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "const HOLD_MS = 500; await page.waitForTimeout(HOLD_MS);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "await win.page.waitForTimeout(2_500);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "await target.page.waitForTimeout(1_000);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "const tab = page; await tab.waitForTimeout(50);",
      errors: [{ messageId: "noFixedSleep" }],
    },
    {
      code: "async function step(view: unknown) { await view.waitForTimeout(100); } await step(page);",
      errors: [{ messageId: "noFixedSleep" }],
    },
  ],
});
