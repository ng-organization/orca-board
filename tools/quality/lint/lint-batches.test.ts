import { expect, it } from "vitest";
import {
  DEFAULT_LINT_BATCH_RULES,
  classifyLintCliArgs,
  findDuplicateCoveredFiles,
  findUncoveredLintFiles,
  formatDuplicateReport,
  formatUncoveredReport,
  normalizeRepoPath,
  resolveLintBatches,
  targetCoversFile,
  validateBatchPlan,
} from "./lint-batches.ts";

it("normalizeRepoPath 统一正斜杠并去掉开头的 ./", () => {
  expect(normalizeRepoPath("./apps\\server\\src\\index.ts")).toBe("apps/server/src/index.ts");
  expect(normalizeRepoPath("eslint.config.ts")).toBe("eslint.config.ts");
});

it("targetCoversFile 精确匹配文件与目录前缀且拒绝 . 和空目标", () => {
  expect(targetCoversFile("apps/board", "apps/board/src/index.ts")).toBe(true);
  expect(targetCoversFile("apps/board", "apps/board-extra/index.ts")).toBe(false);
  expect(targetCoversFile("eslint.config.ts", "eslint.config.ts")).toBe(true);
  expect(targetCoversFile(".", "eslint.config.ts")).toBe(false);
  expect(targetCoversFile("", "eslint.config.ts")).toBe(false);
});

it("resolveLintBatches 按规则拆分批次并对 apps/server/src 直属文件按 chunkSize 切片且零重复", () => {
  const sampleFiles = [
    ".dependency-cruiser.mjs",
    "eslint.config.ts",
    "vitest.config.ts",
    "apps/board/src/index.ts",
    "apps/cli/src/bin.ts",
    "apps/server/src/adapters/a.ts",
    "apps/server/src/api/b.ts",
    "apps/server/src/service/c.ts",
    "apps/server/src/testing/d.ts",
    "apps/server/src/entry-1.ts",
    "apps/server/src/entry-2.ts",
    "apps/server/src/entry-3.ts",
    "packages/contract/src/index.ts",
    "tools/check-pr-guard.ts",
    "tools/quality/check-shared.ts",
  ];
  const rules = DEFAULT_LINT_BATCH_RULES.map((rule) =>
    rule.kind === "direct-children" ? { ...rule, chunkSize: 2 } : rule,
  );
  const batches = resolveLintBatches(sampleFiles, rules);
  expect(validateBatchPlan(sampleFiles, batches)).toEqual({ ok: true });
  const serverDirect = batches.filter((batch) => batch.name.startsWith("apps/server/src (direct)"));
  expect(serverDirect.map((batch) => batch.targets)).toEqual([
    ["apps/server/src/entry-1.ts", "apps/server/src/entry-2.ts"],
    ["apps/server/src/entry-3.ts"],
  ]);
});

it("新增未归批文件、新顶层目录或 apps/server/src 新子目录时覆盖校验列出全部漏网路径", () => {
  const files = [
    "eslint.config.ts",
    "zz-unbatched.ts",
    "zz-dir/probe.mjs",
    "apps/zz-app/src/index.ts",
    "apps/server/src/zz-subdir/helper.ts",
    ".github/zz-script.mjs",
  ];
  const batches = resolveLintBatches(files, DEFAULT_LINT_BATCH_RULES);
  const uncovered = findUncoveredLintFiles(files, batches);
  expect(uncovered).toEqual([
    ".github/zz-script.mjs",
    "apps/server/src/zz-subdir/helper.ts",
    "apps/zz-app/src/index.ts",
    "zz-dir/probe.mjs",
    "zz-unbatched.ts",
  ]);
  const report = formatUncoveredReport(uncovered);
  for (const path of uncovered) {
    expect(report).toContain(path);
  }
});

it("validateBatchPlan 在待查文件或批次为空时返回非 0 退出码 2", () => {
  const emptyFiles = validateBatchPlan([], [{ name: "root", targets: ["eslint.config.ts"], fileCount: 1 }]);
  expect(emptyFiles).toMatchObject({ ok: false, exitCode: 2 });
  const emptyBatches = validateBatchPlan(["eslint.config.ts"], []);
  expect(emptyBatches).toMatchObject({ ok: false, exitCode: 2 });
});

it("findDuplicateCoveredFiles 与 validateBatchPlan 拦下跨批次重复覆盖", () => {
  const files = ["apps/board/src/index.ts", "apps/cli/src/bin.ts"];
  const overlapping = [
    { name: "batch-a", targets: ["apps"], fileCount: 2 },
    { name: "batch-b", targets: ["apps/board"], fileCount: 1 },
  ];
  const duplicates = findDuplicateCoveredFiles(files, overlapping);
  expect(duplicates).toEqual([{ file: "apps/board/src/index.ts", batches: ["batch-a", "batch-b"] }]);
  expect(formatDuplicateReport(duplicates)).toContain("apps/board/src/index.ts");
  const validation = validateBatchPlan(files, overlapping);
  const message = validation.ok ? "" : validation.message;
  expect(validation).toMatchObject({ ok: false, exitCode: 1 });
  expect(message).toContain("batch-a");
  expect(message).toContain("batch-b");
});

it("classifyLintCliArgs 正确区分纯开关、带值开关、帮助版本开关与位置路径参数", () => {
  expect(classifyLintCliArgs([])).toEqual({ kind: "batched", extraFlags: [] });
  expect(classifyLintCliArgs(["--"])).toEqual({ kind: "batched", extraFlags: [] });
  expect(classifyLintCliArgs(["--fix", "--quiet"])).toEqual({
    kind: "batched",
    extraFlags: ["--fix", "--quiet"],
  });
  expect(classifyLintCliArgs(["--format", "stylish", "-c", "custom.config.ts", "--ignore-pattern", "foo/**"])).toEqual({
    kind: "batched",
    extraFlags: ["--format", "stylish", "-c", "custom.config.ts", "--ignore-pattern", "foo/**"],
  });
  expect(classifyLintCliArgs(["--help"])).toEqual({ kind: "utility", args: ["--help"] });
  expect(classifyLintCliArgs(["-v"])).toEqual({ kind: "utility", args: ["-v"] });
  expect(classifyLintCliArgs(["--", "apps/cli/src/bin.ts"])).toEqual({
    kind: "explicit-targets",
    args: ["apps/cli/src/bin.ts"],
  });
  expect(classifyLintCliArgs(["--fix", "--", "-weird-name.ts"])).toEqual({
    kind: "explicit-targets",
    args: ["--fix", "--", "-weird-name.ts"],
  });
  expect(classifyLintCliArgs(["--format", "json", "apps/cli/src/bin.ts"])).toEqual({
    kind: "explicit-targets",
    args: ["--format", "json", "apps/cli/src/bin.ts"],
  });
});
