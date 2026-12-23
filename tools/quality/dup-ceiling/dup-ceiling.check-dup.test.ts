// check:dup 自己的两道底线（#1320）：测试那道一个文件都没扫到不算过；起第三方的 jscpd 时不把写权限令牌带给它。
import { runJscpd } from "jscpd";
import { afterEach, expect, it, vi } from "vitest";
import { measureTestDup, runDupChecks } from "../check-dup.ts";

vi.mock("jscpd", () => ({ runJscpd: vi.fn(() => ({ status: 0 })) }));

afterEach(() => {
  vi.unstubAllEnvs();
});

it("测试那道扫到 0 个文件：重复率是 0 也判红，并说明原因", async () => {
  let stderr = "";
  const summary = await runDupChecks({
    cwd: "/mock-repo",
    runner: () => ({ status: 0, measurement: { percentage: 0, sources: 0 } }),
    readCeilingInputs: () => Promise.resolve({ fileThreshold: 3, lowest: { ok: true, percentage: 3 } }),
    io: { writeStdout: () => undefined, writeStderr: (text) => { stderr += text; } },
  });
  expect(summary.failedGates).toEqual(["测试文件（tools/quality/jscpd-tests.json）"]);
  expect(stderr).toContain("一个测试文件都没扫到");
});

it("起 jscpd 时环境里没有 GITHUB_TOKEN，别的照旧", () => {
  vi.stubEnv("GITHUB_TOKEN", "sample-token-1320");
  vi.stubEnv("ORCA_SAMPLE_1320", "kept");
  measureTestDup(process.cwd());
  const env = vi.mocked(runJscpd).mock.lastCall?.[1]?.env;
  expect(env?.["ORCA_SAMPLE_1320"]).toBe("kept");
  expect(env?.["GITHUB_TOKEN"]).toBeUndefined();
});
