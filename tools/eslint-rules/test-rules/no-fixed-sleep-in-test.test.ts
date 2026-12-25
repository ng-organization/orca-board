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
    ],
  },
  valid: [
    "vi.useFakeTimers(); vi.advanceTimersByTime(100);",
    "await Promise.resolve();",
    "await waitForEvent(emitter, 'ready');",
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
  ],
});
