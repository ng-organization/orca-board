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

export interface DuplicateCoverageEntry {
  readonly file: string;
  readonly batches: readonly string[];
}

export type BatchPlanValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly exitCode: number; readonly message: string };

export type LintCliPlan =
  | { readonly kind: "batched"; readonly extraFlags: readonly string[] }
  | { readonly kind: "utility"; readonly args: readonly string[] }
  | { readonly kind: "explicit-targets"; readonly args: readonly string[] };

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-f",
  "--format",
  "-c",
  "--config",
  "-o",
  "--output-file",
  "--cache-location",
  "--cache-strategy",
  "--concurrency",
  "--flag",
  "--parser",
  "--parser-options",
  "--plugin",
  "--rule",
  "--max-warnings",
  "--report-unused-disable-directives-severity",
  "--suppressions-location",
  "--ext",
  "--ignore-pattern",
  "--global",
  "--env",
  "--resolve-plugins-relative-to",
  "--rulesdir",
  "--stdin-filename",
]);

const UTILITY_FLAGS: ReadonlySet<string> = new Set(["--help", "-h", "--version", "-v"]);

/**
 * 全仓 lint 分批规则（严禁使用 `.`；apps/server/src 拆分以控制单批内存，
 * 新增顶层目录、根目录文件、apps/ 下新应用与 apps/server/src 下新子目录均会被覆盖校验拦截）。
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
    paths: ["packages"],
  },
  {
    name: "tools",
    kind: "paths",
    paths: ["tools"],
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

export function findDuplicateCoveredFiles(
  lintableFiles: readonly string[],
  batches: readonly LintBatch[],
): DuplicateCoverageEntry[] {
  const duplicates: DuplicateCoverageEntry[] = [];
  const sortedUnique = [...new Set(lintableFiles.map(normalizeRepoPath))].sort(compareCodeUnitOrder);
  for (const file of sortedUnique) {
    const matchedBatches = batches
      .filter((batch) => batch.targets.some((target) => targetCoversFile(target, file)))
      .map((batch) => batch.name);
    if (matchedBatches.length > 1) {
      duplicates.push({ file, batches: matchedBatches });
    }
  }
  return duplicates;
}

export function formatUncoveredReport(uncovered: readonly string[]): string {
  const lines = uncovered.map((file) => `  - ${file}`);
  return [
    `Lint 分批覆盖校验失败：以下 ${String(uncovered.length)} 个待检查文件未被任何批次覆盖：`,
    ...lines,
    "请将其所属目录或文件显式加入 tools/quality/lint/lint-batches.ts 的 DEFAULT_LINT_BATCH_RULES。",
  ].join("\n");
}

export function formatDuplicateReport(duplicates: readonly DuplicateCoverageEntry[]): string {
  const lines = duplicates.map((entry) => `  - ${entry.file}（批次：${entry.batches.join("、")}）`);
  return [
    `Lint 分批重复覆盖校验失败：以下 ${String(duplicates.length)} 个待检查文件被多个批次重复覆盖：`,
    ...lines,
    "请调整 tools/quality/lint/lint-batches.ts 的 DEFAULT_LINT_BATCH_RULES 确保每个文件只归入一个批次。",
  ].join("\n");
}

export function validateBatchPlan(
  lintableFiles: readonly string[],
  batches: readonly LintBatch[],
): BatchPlanValidation {
  if (lintableFiles.length === 0) {
    return { ok: false, exitCode: 2, message: "Lint 分批校验失败：未发现任何待检查文件（疑似目录或配置异常）。" };
  }
  if (batches.length === 0) {
    return { ok: false, exitCode: 2, message: "Lint 分批校验失败：计算出的批次列表为空，拒绝静默通过。" };
  }
  const uncovered = findUncoveredLintFiles(lintableFiles, batches);
  if (uncovered.length > 0) {
    return { ok: false, exitCode: 1, message: formatUncoveredReport(uncovered) };
  }
  const duplicates = findDuplicateCoveredFiles(lintableFiles, batches);
  if (duplicates.length > 0) {
    return { ok: false, exitCode: 1, message: formatDuplicateReport(duplicates) };
  }
  return { ok: true };
}

interface ParsedCliTokens {
  readonly flags: string[];
  readonly paths: string[];
  readonly hasUtilityFlag: boolean;
}

function parseCliTokens(argv: readonly string[]): ParsedCliTokens {
  const flags: string[] = [];
  const paths: string[] = [];
  let positionalOnly = false;
  let hasUtilityFlag = false;
  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx] ?? "";
    if (positionalOnly) {
      paths.push(arg);
    } else if (arg === "--") {
      positionalOnly = true;
    } else if (!arg.startsWith("-") || arg === "-") {
      paths.push(arg);
    } else if (UTILITY_FLAGS.has(arg)) {
      hasUtilityFlag = true;
      flags.push(arg);
    } else if (VALUE_FLAGS.has(arg)) {
      flags.push(arg);
      if (idx + 1 < argv.length) {
        flags.push(argv[idx + 1] ?? "");
        idx += 1;
      }
    } else {
      flags.push(arg);
    }
  }
  return { flags, paths, hasUtilityFlag };
}

export function classifyLintCliArgs(argv: readonly string[]): LintCliPlan {
  const parsed = parseCliTokens(argv);
  if (parsed.paths.length > 0) {
    const args = argv[0] === "--" ? argv.slice(1) : argv;
    return { kind: "explicit-targets", args };
  }
  if (parsed.hasUtilityFlag) {
    return { kind: "utility", args: parsed.flags };
  }
  return { kind: "batched", extraFlags: parsed.flags };
}
