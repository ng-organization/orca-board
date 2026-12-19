import { expect, it } from "vitest";
import {
  DEFAULT_LINT_BATCH_RULES,
  findUncoveredLintFiles,
  formatUncoveredReport,
  normalizeExplicitCliArgs,
  normalizeRepoPath,
  resolveLintBatches,
  targetCoversFile,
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

it("resolveLintBatches 按规则拆分批次并对 apps/server/src 直属文件按 chunkSize 切片", () => {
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
  expect(findUncoveredLintFiles(sampleFiles, batches)).toEqual([]);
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
    "packages/zz-pkg/src/index.ts",
    "tools/zz-tool/run.ts",
    "apps/server/src/zz-subdir/helper.ts",
    ".github/zz-script.mjs",
  ];
  const batches = resolveLintBatches(files, DEFAULT_LINT_BATCH_RULES);
  const uncovered = findUncoveredLintFiles(files, batches);
  expect(uncovered).toEqual([
    ".github/zz-script.mjs",
    "apps/server/src/zz-subdir/helper.ts",
    "apps/zz-app/src/index.ts",
    "packages/zz-pkg/src/index.ts",
    "tools/zz-tool/run.ts",
    "zz-dir/probe.mjs",
    "zz-unbatched.ts",
  ]);
  const report = formatUncoveredReport(uncovered);
  for (const path of uncovered) {
    expect(report).toContain(path);
  }
});

it("normalizeExplicitCliArgs 只剥离单个前导 --", () => {
  expect(normalizeExplicitCliArgs(["--", "apps/cli/src/bin.ts"])).toEqual(["apps/cli/src/bin.ts"]);
  expect(normalizeExplicitCliArgs(["apps/cli/src/bin.ts"])).toEqual(["apps/cli/src/bin.ts"]);
  expect(normalizeExplicitCliArgs([])).toEqual([]);
});
