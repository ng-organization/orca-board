import { expect, it } from "vitest";
import { classifyLintCliArgs } from "./lint-cli-args.ts";

it("classifyLintCliArgs 正确处理 pnpm 前导 -- 与仅开关参数（走分批模式）", () => {
  expect(classifyLintCliArgs([])).toEqual({ kind: "batched", extraFlags: [] });
  expect(classifyLintCliArgs(["--"])).toEqual({ kind: "batched", extraFlags: [] });
  expect(classifyLintCliArgs(["--", "--fix"])).toEqual({ kind: "batched", extraFlags: ["--fix"] });
  expect(classifyLintCliArgs(["--", "--fix", "--fix-type", "problem"])).toEqual({
    kind: "batched",
    extraFlags: ["--fix", "--fix-type", "problem"],
  });
  expect(classifyLintCliArgs(["--", "--quiet", "--cache-file", ".eslintcache"])).toEqual({
    kind: "batched",
    extraFlags: ["--quiet", "--cache-file", ".eslintcache"],
  });
  expect(classifyLintCliArgs(["--", "--report-unused-inline-configs", "error"])).toEqual({
    kind: "batched",
    extraFlags: ["--report-unused-inline-configs", "error"],
  });
  expect(classifyLintCliArgs(["--", "--suppress-rule", "no-console"])).toEqual({
    kind: "batched",
    extraFlags: ["--suppress-rule", "no-console"],
  });
});

it("classifyLintCliArgs 将工具类开关走单次直通并拦下悬空带值开关", () => {
  expect(classifyLintCliArgs(["--", "--print-config", "package.json"])).toEqual({
    kind: "utility",
    args: ["--print-config", "package.json"],
  });
  expect(classifyLintCliArgs(["--", "--env-info"])).toEqual({
    kind: "utility",
    args: ["--env-info"],
  });
  expect(classifyLintCliArgs(["--", "--help"])).toEqual({
    kind: "utility",
    args: ["--help"],
  });
  expect(classifyLintCliArgs(["--", "--inspect-config"])).toEqual({
    kind: "utility",
    args: ["--inspect-config"],
  });
  expect(classifyLintCliArgs(["--", "--format"])).toMatchObject({ kind: "error", exitCode: 2 });
  expect(classifyLintCliArgs(["--", "--print-config"])).toMatchObject({ kind: "error", exitCode: 2 });
});

it("classifyLintCliArgs 正确识别显式路径与第二个 -- 终止符", () => {
  expect(classifyLintCliArgs(["--", "--", "-odd.ts"])).toEqual({
    kind: "explicit-targets",
    flags: [],
    paths: ["-odd.ts"],
    hasTerminator: true,
  });
  expect(classifyLintCliArgs(["--", "apps/cli/src/index.ts"])).toEqual({
    kind: "explicit-targets",
    flags: [],
    paths: ["apps/cli/src/index.ts"],
    hasTerminator: false,
  });
  expect(classifyLintCliArgs(["--", "--format", "json", "apps/cli/src/bin.ts"])).toEqual({
    kind: "explicit-targets",
    flags: ["--format", "json"],
    paths: ["apps/cli/src/bin.ts"],
    hasTerminator: false,
  });
});
