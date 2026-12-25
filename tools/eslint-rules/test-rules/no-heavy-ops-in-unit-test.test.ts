import { noHeavyOpsInUnitTestRule } from "./no-heavy-ops-in-unit-test.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

runOrcaRuleTest({
  ruleName: "no-heavy-ops-in-unit-test",
  rule: noHeavyOpsInUnitTestRule,
  origin: "#59：单元测试起子进程或引入完整编译器导致测试慢且在 CI 超时",
  taught: {
    noHeavyOpsInUnitTest: [
      { inMessage: "改为测试纯函数或注入轻量内存替身", inValid: "const fakeRunner = { exec: () => 'ok' };" },
      { inMessage: "移入 *.integration.test.ts", inValid: ".integration.test.ts" },
      { inMessage: "*.e2e.test.ts", inValid: ".e2e.test.ts" },
    ],
  },
  valid: [
    'import { readFile } from "node:fs/promises";',
    'import { join } from "node:path";',
    'import { expect, it } from "vitest";',
    'import { parseJson } from "@orca-board/contract";',
    'import { createRuleTester } from "./rule-tester.ts";',
    "const fakeRunner = { exec: () => 'ok' }; fakeRunner.exec();",
    {
      filename: "apps/server/src/sample.integration.test.ts",
      code: 'import { execFile } from "node:child_process";',
    },
    {
      filename: "apps/board/src/sample.e2e.test.ts",
      code: 'import { ESLint } from "eslint";',
    },
  ],
  invalid: [
    {
      code: 'import { execFile } from "node:child_process";',
      errors: [{ messageId: "noHeavyOpsInUnitTest" }],
    },
    {
      code: 'import { spawn } from "child_process";',
      errors: [{ messageId: "noHeavyOpsInUnitTest" }],
    },
    {
      code: 'import { Worker } from "node:worker_threads";',
      errors: [{ messageId: "noHeavyOpsInUnitTest" }],
    },
    {
      code: 'import { ESLint } from "eslint";',
      errors: [{ messageId: "noHeavyOpsInUnitTest" }],
    },
    {
      code: 'import ts from "typescript";',
      errors: [{ messageId: "noHeavyOpsInUnitTest" }],
    },
    {
      code: 'import { cruise } from "dependency-cruiser";',
      errors: [{ messageId: "noHeavyOpsInUnitTest" }],
    },
    {
      code: 'import extract from "dependency-cruiser/config-utl/extract-depcruise-options";',
      errors: [{ messageId: "noHeavyOpsInUnitTest" }],
    },
    {
      code: 'async function load() { return import("node:child_process"); }',
      errors: [{ messageId: "noHeavyOpsInUnitTest" }],
    },
    {
      code: 'const cp = require("child_process");',
      errors: [{ messageId: "noHeavyOpsInUnitTest" }],
    },
  ],
});
