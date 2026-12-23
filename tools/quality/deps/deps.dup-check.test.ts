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
// 上限怎么算由 ../dup-ceiling/dup-ceiling.test.ts 管；这里给一个用不到上限的实测，只看两道怎么串。
const MEASURED = { percentage: 1, sources: 10 };

async function runWithResults(results: readonly DupRunnerResult[]): Promise<{
  readonly summary: Awaited<ReturnType<typeof runDupChecks>>;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: readonly (readonly string[])[];
}> {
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
    return results[index] ?? { status: 0, measurement: MEASURED };
  };
  const summary = await runDupChecks({
    cwd: "/mock-repo",
    runner,
    io,
    readCeilingInputs: () => Promise.resolve({ fileThreshold: 3, lowest: { ok: true, percentage: 3 } }),
  });
  return { summary, stdout, stderr, calls };
}

it("两道检查都通过时依次执行并输出两道结果", async () => {
  const { summary, stdout, stderr, calls } = await runWithResults([
    { status: 0 },
    { status: 0, measurement: MEASURED },
  ]);

  expect(summary).toEqual({ ok: true, exitCode: 0, failedGates: [] });
  expect(calls).toEqual(
    DUP_GATES.map((gate) => ["--config", gate.configPath, "apps", "packages", "tools"]),
  );
  expect(stdout).toContain(`${CODE_GATE}通过`);
  expect(stdout).toContain(`${TESTS_GATE}通过`);
  expect(stderr).toBe("");
});

it("仅非测试道失败时仍继续跑测试道，返回非 0 并点名非测试道", async () => {
  const { summary, stdout, stderr, calls } = await runWithResults([
    { status: 1 },
    { status: 0, measurement: MEASURED },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [CODE_GATE] });
  expect(calls).toHaveLength(2);
  expect(stderr).toContain(`${CODE_GATE}未通过（退出码 1）`);
  expect(stderr).toContain(`失败道次：${CODE_GATE}。`);
  expect(stderr).not.toContain(TESTS_GATE);
  expect(stdout).toContain(`${TESTS_GATE}通过`);
});

it("仅测试道失败时返回非 0 并点名测试道及真实退出码", async () => {
  const { summary, stdout, stderr, calls } = await runWithResults([
    { status: 0 },
    { status: 2, measurement: MEASURED },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [TESTS_GATE] });
  expect(calls).toHaveLength(2);
  expect(stdout).toContain(`${CODE_GATE}通过`);
  expect(stderr).toContain(`${TESTS_GATE}未通过（退出码 2）`);
  expect(stderr).toContain(`失败道次：${TESTS_GATE}。`);
  expect(stderr).not.toContain(CODE_GATE);
});

it("两道检查都失败时在汇总行同时列出两道", async () => {
  const { summary, stderr, calls } = await runWithResults([
    { status: 1 },
    { status: 1, measurement: MEASURED },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [CODE_GATE, TESTS_GATE] });
  expect(calls).toHaveLength(2);
  expect(stderr).toContain(`${CODE_GATE}未通过（退出码 1）`);
  expect(stderr).toContain(`${TESTS_GATE}未通过（退出码 1）`);
  expect(stderr).toContain(`失败道次：${CODE_GATE}、${TESTS_GATE}。`);
});

it("单道启动失败时记录错误原因、继续跑下一道并点名失败道", async () => {
  const { summary, stdout, stderr, calls } = await runWithResults([
    { status: null, error: new Error("binary missing") },
    { status: 0, measurement: MEASURED },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [CODE_GATE] });
  expect(calls).toHaveLength(2);
  expect(stderr).toContain(`${CODE_GATE}启动失败：binary missing`);
  expect(stderr).toContain(`失败道次：${CODE_GATE}。`);
  expect(stdout).toContain(`${TESTS_GATE}通过`);
});

it("status 为 null 且无 error 时按退出码 1 判失败并点名该道", async () => {
  const { summary, stderr } = await runWithResults([
    { status: 0 },
    { status: null },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [TESTS_GATE] });
  expect(stderr).toContain(`${TESTS_GATE}未通过（退出码 1）`);
  expect(stderr).toContain(`失败道次：${TESTS_GATE}。`);
});

it("测试道退出码是 0 却没量出重复率时判失败并点名该道，不当成通过", async () => {
  const { summary, stderr } = await runWithResults([
    { status: 0 },
    { status: 0 },
  ]);

  expect(summary).toEqual({ ok: false, exitCode: 1, failedGates: [TESTS_GATE] });
  expect(stderr).toContain(`失败道次：${TESTS_GATE}。`);
});
