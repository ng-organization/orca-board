// 回放旧代码时用的 Vitest 报告器。自带的 JSON 报告丢掉了判定要看的东西：
// describe 级钩子的错误原文、一处的第几条错误、被包住的原因（cause）。
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SerializedError } from "vitest";
import type { Reporter, TestModule } from "vitest/node";
import { z } from "zod";

export const REPLAY_REPORTER_PATH = fileURLToPath(import.meta.url);
export const REPLAY_REPORT_ENV = "ORCA_REPLAY_REPORT";
const MAX_CAUSE_DEPTH = 5;

const ErrorSchema = z.object({
  name: z.string().optional(),
  message: z.string().catch(""),
  stack: z.string().optional(),
  cause: z.unknown().optional(),
});

function errorText(raw: unknown, depth = 0): string {
  const parsed = ErrorSchema.safeParse(raw);
  if (!parsed.success) return "";
  const { name, message, stack, cause } = parsed.data;
  const prefix = name === undefined || name === "Error" ? "" : `${name}: `;
  const own = stack ?? `${prefix}${message}`;
  const inner = depth < MAX_CAUSE_DEPTH ? errorText(cause, depth + 1) : "";
  return inner === "" ? own : `${own}\nCaused by: ${inner}`;
}

/** 每个装载、钩子、用例各记一条，错误按发生的先后排。 */
function moduleReport(module: TestModule) {
  const failedTests = [...module.children.allTests("failed")].map((test) => ({
    file: module.moduleId,
    testName: test.fullName,
    messages: (test.result().errors ?? []).map((error) => errorText(error)),
  }));
  const scopes = [
    { scope: "", errors: module.errors() },
    ...[...module.children.allSuites()].map((suite) => ({ scope: suite.fullName, errors: suite.errors() })),
  ];
  const hookFailures = scopes
    .filter(({ errors }) => errors.length > 0)
    .map(({ scope, errors }) => ({ file: module.moduleId, scope, messages: errors.map((error) => errorText(error)) }));
  return { failedTests, hookFailures };
}

/** @public 由旧代码工作树里的 Vitest 按路径装载。 */
export default class ReplayReporter implements Reporter {
  onTestRunEnd(modules: readonly TestModule[], unhandledErrors: readonly SerializedError[]): void {
    const target = process.env[REPLAY_REPORT_ENV];
    if (target === undefined || target === "") return;
    const reports = modules.map(moduleReport);
    writeFileSync(
      target,
      JSON.stringify({
        moduleCount: modules.length,
        failedTests: reports.flatMap((report) => report.failedTests),
        hookFailures: reports.flatMap((report) => report.hookFailures),
        unhandled: unhandledErrors.map((error) => errorText(error)),
      }),
    );
  }
}
