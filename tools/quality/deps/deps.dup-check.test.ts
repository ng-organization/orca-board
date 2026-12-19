import { expect, it } from "vitest";
import {
  DUP_GATES,
  runDupChecks,
  type DupCheckIO,
  type DupRunner,
  type DupRunnerResult,
} from "../check-dup.ts";

const CODE_GATE = "非测试代码（tools/quality/jscpd.json）";
const TESTS_GATE = "测试文件（tools/quality/jscpd-tests.json）";

function runWithResults(results: readonly DupRunnerResult[]): {
  readonly summary: ReturnType<typeof runDupChecks>;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: readonly (readonly string[])[];
} {
  let stdout = "";
  let stderr = "";
  const calls: (readonly string[])[] = [];
  const io: DupCheckIO = {
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: (text) => {
      stderr += text;
    },
  };
  const runner: DupRunner = (args) => {
    const index = calls.length;
    calls.push(args);
    return results[index] ?? { status: 0 };
  };
  const summary = runDupChecks({ cwd: "/mock-repo", runner, io });
  return { summary, stdout, stderr, calls };
}

it("两道检查都通过时依次执行并输出两道结果", () => {
  const { summary, stdout, stderr, calls } = runWithResults([
    { status: 0 },
    { status: 0 },
  ]);

  expect(summary).toEqual({ ok: true, exitCode: 0, failedGates: [] });
  expect(calls).toEqual(
    DUP_GATES.map((gate) => ["--config", gate.configPath, "apps", "packages", "tools"]),
  );
  expect(stdout).toContain(`${CODE_GATE}通过`);
  expect(stdout).toContain(`${TESTS_GATE}通过`);
  expect(stderr).toBe("");
});

it("仅非测试道失败时仍继续跑测试道，返回非 0 并点名非测试道", () => {
  const { summary, stdout, stderr, calls } = runWithResults([
    { status: 1 },
    { status: 0 },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [CODE_GATE] });
  expect(calls).toHaveLength(2);
  expect(stderr).toContain(`${CODE_GATE}未通过（退出码 1）`);
  expect(stderr).toContain(`失败道次：${CODE_GATE}。`);
  expect(stderr).not.toContain(TESTS_GATE);
  expect(stdout).toContain(`${TESTS_GATE}通过`);
});

it("仅测试道失败时返回非 0 并点名测试道及真实退出码", () => {
  const { summary, stdout, stderr, calls } = runWithResults([
    { status: 0 },
    { status: 2 },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [TESTS_GATE] });
  expect(calls).toHaveLength(2);
  expect(stdout).toContain(`${CODE_GATE}通过`);
  expect(stderr).toContain(`${TESTS_GATE}未通过（退出码 2）`);
  expect(stderr).toContain(`失败道次：${TESTS_GATE}。`);
  expect(stderr).not.toContain(CODE_GATE);
});

it("两道检查都失败时在汇总行同时列出两道", () => {
  const { summary, stderr, calls } = runWithResults([
    { status: 1 },
    { status: 1 },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [CODE_GATE, TESTS_GATE] });
  expect(calls).toHaveLength(2);
  expect(stderr).toContain(`${CODE_GATE}未通过（退出码 1）`);
  expect(stderr).toContain(`${TESTS_GATE}未通过（退出码 1）`);
  expect(stderr).toContain(`失败道次：${CODE_GATE}、${TESTS_GATE}。`);
});

it("单道启动失败时记录错误原因、继续跑下一道并点名失败道", () => {
  const { summary, stdout, stderr, calls } = runWithResults([
    { status: null, error: new Error("binary missing") },
    { status: 0 },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [CODE_GATE] });
  expect(calls).toHaveLength(2);
  expect(stderr).toContain(`${CODE_GATE}启动失败：binary missing`);
  expect(stderr).toContain(`失败道次：${CODE_GATE}。`);
  expect(stdout).toContain(`${TESTS_GATE}通过`);
});

it("status 为 null 且无 error 时按退出码 1 判失败并点名该道", () => {
  const { summary, stderr } = runWithResults([
    { status: 0 },
    { status: null },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [TESTS_GATE] });
  expect(stderr).toContain(`${TESTS_GATE}未通过（退出码 1）`);
  expect(stderr).toContain(`失败道次：${TESTS_GATE}。`);
});
