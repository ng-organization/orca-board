import { compareCodeUnitOrder } from "../check-shared.ts";

export type BatchRule =
  | {
      readonly name: string;
      readonly kind: "paths";
      readonly paths: readonly string[];
    }
  | {
      readonly name: string;
      readonly kind: "direct-children";
      readonly directory: string;
      readonly chunkSize: number;
    };

export interface LintBatch {
  readonly name: string;
  readonly targets: readonly string[];
  readonly fileCount: number;
}

/**
 * 全仓 lint 分批规则（显式列出根文件、应用、子包与工具目录，严禁使用 `.` 或通配吞入新增顶层目录）。
 * `apps/server/src` 根下平铺文件按 direct-children 切批，避免新子目录静默跳过，同时控制单批内存。
 */
export const DEFAULT_LINT_BATCH_RULES: readonly BatchRule[] = [
  {
    name: "root",
    kind: "paths",
    paths: [".dependency-cruiser.mjs", "eslint.config.ts", "vitest.config.ts"],
  },
  {
    name: "apps/board",
    kind: "paths",
    paths: ["apps/board"],
  },
  {
    name: "apps/cli",
    kind: "paths",
    paths: ["apps/cli"],
  },
  {
    name: "apps/server/src/adapters",
    kind: "paths",
    paths: ["apps/server/src/adapters"],
  },
  {
    name: "apps/server/src/api",
    kind: "paths",
    paths: ["apps/server/src/api"],
  },
  {
    name: "apps/server/src/service",
    kind: "paths",
    paths: ["apps/server/src/service"],
  },
  {
    name: "apps/server/src/testing",
    kind: "paths",
    paths: ["apps/server/src/testing"],
  },
  {
    name: "apps/server/src (direct)",
    kind: "direct-children",
    directory: "apps/server/src",
    chunkSize: 140,
  },
  {
    name: "packages",
    kind: "paths",
    paths: [
      "packages/charters",
      "packages/contract",
      "packages/host-runtime",
      "packages/i18n",
      "packages/leak-scan",
      "packages/outbound-args",
    ],
  },
  {
    name: "tools",
    kind: "paths",
    paths: [
      "tools/check-git-push.ts",
      "tools/check-outbound-github.ts",
      "tools/check-pr-guard.ts",
      "tools/guard-shared.ts",
      "tools/install-shims.ts",
      "tools/run-with-ci-env.ts",
      "tools/ci-guards",
      "tools/docs",
      "tools/eslint-rules",
      "tools/guard",
      "tools/i18n",
      "tools/layout",
      "tools/quality",
      "tools/release",
      "tools/testing",
      "tools/workflows",
    ],
  },
];

export function normalizeRepoPath(rawPath: string): string {
  const slashPath = rawPath.split("\\").join("/");
  return slashPath.startsWith("./") ? slashPath.slice(2) : slashPath;
}

export function targetCoversFile(target: string, file: string): boolean {
  const normTarget = normalizeRepoPath(target);
  const normFile = normalizeRepoPath(file);
  if (normTarget.length === 0 || normTarget === ".") {
    return false;
  }
  return normFile === normTarget || normFile.startsWith(`${normTarget}/`);
}

function isDirectChild(directory: string, file: string): boolean {
  const prefix = `${normalizeRepoPath(directory)}/`;
  if (!file.startsWith(prefix)) {
    return false;
  }
  return !file.slice(prefix.length).includes("/");
}

function expandDirectChildRule(
  rule: Extract<BatchRule, { readonly kind: "direct-children" }>,
  sortedLintable: readonly string[],
): LintBatch[] {
  const matched = sortedLintable.filter((file) => isDirectChild(rule.directory, file));
  if (matched.length === 0) {
    return [];
  }
  const chunkSize = Math.max(1, rule.chunkSize);
  const batches: LintBatch[] = [];
  const totalChunks = Math.ceil(matched.length / chunkSize);
  for (let idx = 0; idx < totalChunks; idx += 1) {
    const targets = matched.slice(idx * chunkSize, (idx + 1) * chunkSize);
    const name = totalChunks === 1 ? rule.name : `${rule.name} [${String(idx + 1)}/${String(totalChunks)}]`;
    batches.push({ name, targets, fileCount: targets.length });
  }
  return batches;
}

function expandPathRule(
  rule: Extract<BatchRule, { readonly kind: "paths" }>,
  sortedLintable: readonly string[],
): LintBatch[] {
  const activeTargets: string[] = [];
  let fileCount = 0;
  for (const target of rule.paths) {
    const matchedCount = sortedLintable.filter((file) => targetCoversFile(target, file)).length;
    if (matchedCount > 0) {
      activeTargets.push(target);
      fileCount += matchedCount;
    }
  }
  if (activeTargets.length === 0) {
    return [];
  }
  return [{ name: rule.name, targets: activeTargets, fileCount }];
}

export function resolveLintBatches(
  lintableFiles: readonly string[],
  rules: readonly BatchRule[] = DEFAULT_LINT_BATCH_RULES,
): LintBatch[] {
  const sortedLintable = [...new Set(lintableFiles.map(normalizeRepoPath))].sort(compareCodeUnitOrder);
  const batches: LintBatch[] = [];
  for (const rule of rules) {
    if (rule.kind === "paths") {
      batches.push(...expandPathRule(rule, sortedLintable));
    } else {
      batches.push(...expandDirectChildRule(rule, sortedLintable));
    }
  }
  return batches;
}

export function findUncoveredLintFiles(
  lintableFiles: readonly string[],
  batches: readonly LintBatch[],
): string[] {
  const allTargets = batches.flatMap((batch) => batch.targets);
  const uncovered = new Set<string>();
  for (const rawFile of lintableFiles) {
    const file = normalizeRepoPath(rawFile);
    if (!allTargets.some((target) => targetCoversFile(target, file))) {
      uncovered.add(file);
    }
  }
  return [...uncovered].sort(compareCodeUnitOrder);
}

export function formatUncoveredReport(uncovered: readonly string[]): string {
  const lines = uncovered.map((file) => `  - ${file}`);
  return [
    `Lint 分批覆盖校验失败：以下 ${String(uncovered.length)} 个待检查文件未被任何批次覆盖：`,
    ...lines,
    "请将其所属目录或文件显式加入 tools/quality/lint/lint-batches.ts 的 DEFAULT_LINT_BATCH_RULES。",
  ].join("\n");
}

export function normalizeExplicitCliArgs(argv: readonly string[]): readonly string[] {
  return argv[0] === "--" ? argv.slice(1) : argv;
}
