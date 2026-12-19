import { expect, it } from "vitest";
import {
  DEFAULT_LINT_BATCH_RULES,
  findDuplicateCoveredFiles,
  findUncoveredLintFiles,
  formatDuplicateReport,
  formatUncoveredReport,
  normalizeRepoPath,
  resolveLintBatches,
  targetCoversFile,
  validateBatchPlan,
} from "./lint-batches.ts";
import {
  LINT_CONCURRENCY_ENV,
  MAX_DEFAULT_LINT_CONCURRENCY,
  computeDefaultLintConcurrency,
  resolveLintConcurrency,
  runWithConcurrency,
} from "./lint-concurrency.ts";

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

it("DEFAULT_LINT_BATCH_RULES 精简到 2–7 条规则且根配置文件不再单独成批", () => {
  expect(DEFAULT_LINT_BATCH_RULES.length).toBeGreaterThanOrEqual(2);
  expect(DEFAULT_LINT_BATCH_RULES.length).toBeLessThanOrEqual(7);
  const rootRule = DEFAULT_LINT_BATCH_RULES.find(
    (rule) => rule.kind === "paths" && rule.paths.includes("eslint.config.ts"),
  );
  expect(rootRule?.kind).toBe("paths");
  const rootPaths = rootRule?.kind === "paths" ? rootRule.paths : [];
  expect(rootPaths).toContain("eslint.config.ts");
  expect(rootPaths.some((path) => path.includes("/"))).toBe(true);
});

it("computeDefaultLintConcurrency 根据 CPU 核数夹在 1–3 之间", () => {
  expect(MAX_DEFAULT_LINT_CONCURRENCY).toBe(3);
  expect(computeDefaultLintConcurrency(0)).toBe(1);
  expect(computeDefaultLintConcurrency(-2)).toBe(1);
  expect(computeDefaultLintConcurrency(Number.NaN)).toBe(1);
  expect(computeDefaultLintConcurrency(1)).toBe(1);
  expect(computeDefaultLintConcurrency(2)).toBe(2);
  expect(computeDefaultLintConcurrency(3)).toBe(3);
  expect(computeDefaultLintConcurrency(4)).toBe(3);
  expect(computeDefaultLintConcurrency(18)).toBe(3);
});

it("resolveLintConcurrency 支持未设置默认、合法正整数覆写，并拒绝 0/负数/空串/非数字", () => {
  expect(resolveLintConcurrency(undefined, 8)).toEqual({ ok: true, concurrency: 3 });
  expect(resolveLintConcurrency(undefined, 2)).toEqual({ ok: true, concurrency: 2 });
  expect(resolveLintConcurrency("1", 8)).toEqual({ ok: true, concurrency: 1 });
  expect(resolveLintConcurrency(" 2 ", 8)).toEqual({ ok: true, concurrency: 2 });
  expect(resolveLintConcurrency("4", 2)).toEqual({ ok: true, concurrency: 4 });

  for (const invalid of ["0", "-1", "", "   ", "abc", "1.5", "01", "2x", "99999999999999999999999"]) {
    const resolved = resolveLintConcurrency(invalid, 8);
    expect(resolved.ok, `预期 ${invalid} 非法`).toBe(false);
    expect(resolved.ok ? 0 : resolved.exitCode).toBe(2);
    expect(resolved.ok ? "" : resolved.message).toContain(LINT_CONCURRENCY_ENV);
  }
});

it("runWithConcurrency 控制并发上限、处理空列表并串行运行 concurrency=1", async () => {
  await runWithConcurrency([], 3, async () => {
    await Promise.resolve();
  });

  const makeDeferred = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
    let resolveFn: () => void = () => undefined;
    const promise = new Promise<void>((res) => {
      resolveFn = res;
    });
    return { promise, resolve: resolveFn };
  };

  const gates = [0, 1, 2, 3, 4].map(() => makeDeferred());
  const started: number[] = [];
  let active = 0;
  let peak = 0;

  const done = runWithConcurrency([0, 1, 2, 3, 4], 2, async (idx) => {
    started.push(idx);
    active += 1;
    peak = Math.max(peak, active);
    await gates[idx]?.promise;
    active -= 1;
  });

  expect(started).toEqual([0, 1]);
  expect(peak).toBe(2);

  gates[0]?.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(started).toEqual([0, 1, 2]);
  expect(peak).toBe(2);

  for (const gate of gates.slice(1)) {
    gate.resolve();
  }
  await done;
  expect(started).toEqual([0, 1, 2, 3, 4]);
  expect(peak).toBe(2);

  const serialOrder: number[] = [];
  let serialActive = 0;
  let serialPeak = 0;
  await runWithConcurrency([10, 20, 30], 1, async (item) => {
    serialActive += 1;
    serialPeak = Math.max(serialPeak, serialActive);
    serialOrder.push(item);
    await Promise.resolve();
    serialActive -= 1;
  });
  expect(serialOrder).toEqual([10, 20, 30]);
  expect(serialPeak).toBe(1);
});
