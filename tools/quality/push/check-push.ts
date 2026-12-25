import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { stripVTControlCharacters } from "node:util";
import { filterLintableChangedFiles, inspectPushGitScope } from "./check-push-git.ts";
import { createProcessGroupSupervisor, type ProcessGroupSupervisor } from "./check-push-process-group.ts";
import {
  resolveLocalPackageBin,
  resolveLocalRepoScript,
  spawnNodeStep,
  type StepOutcome,
} from "./check-push-runner.ts";
import { isEnoentError, runCliIfMain } from "../check-shared.ts";

const REPO_ROOT = process.cwd();
const TIMEOUT_EXIT_CODE = 124;
const LAUNCH_FAILURE_EXIT_CODE = 125;
const RELATIVE_FILE_WITH_DIR_PART =
  "(?:\\./)?(?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+\\.[A-Za-z][A-Za-z0-9]{0,9}(?::\\d+(?::\\d+)?|\\(\\d+,\\d+\\))?";
const ROOT_REPO_FILE_PART =
  "(?:\\./)?(?:package\\.json|tsconfig(?:\\.[A-Za-z0-9_-]+)?\\.json|eslint\\.config\\.[A-Za-z0-9]+|vitest\\.config\\.[A-Za-z0-9]+|GLOSSARY\\.md|AGENTS\\.md|README\\.md|\\.dependency-cruiser\\.[A-Za-z0-9]+)(?::\\d+(?::\\d+)?|\\(\\d+,\\d+\\))?";
const FILE_LOCATION_RE = new RegExp(
  `(?<=^|[\\s"'([\\]→,;])(${RELATIVE_FILE_WITH_DIR_PART}|${ROOT_REPO_FILE_PART})`,
  "gu",
);

interface CheckStepDefinition {
  readonly label: string;
  readonly howToFix: string;
  readonly resolveInvocation: (
    repoRoot: string,
    changedExistingFiles: readonly string[],
  ) => Promise<{ readonly entry: string; readonly args: readonly string[] } | null>;
}

interface CompletedStepRecord {
  readonly definition: CheckStepDefinition;
  readonly outcome: StepOutcome;
  readonly locations: readonly string[];
}

const CHECK_STEP_DEFINITIONS: readonly CheckStepDefinition[] = [
  {
    label: "eslint（改过的代码文件）",
    howToFix: "请打开上方列出的代码文件，按 eslint 报出的行号与规则修好语法、复杂度或规范问题。",
    async resolveInvocation(repoRoot, changedExistingFiles) {
      const targets = await filterLintableChangedFiles(repoRoot, changedExistingFiles);
      if (targets.length === 0) {
        return null;
      }
      const entry = await resolveLocalPackageBin(repoRoot, "eslint", "eslint");
      return { entry, args: ["--max-warnings=0", "--", ...targets] };
    },
  },
  {
    label: "knip（死代码）",
    howToFix: "请按 knip 列出的位置清理未引用的文件、导出或多余依赖项。",
    async resolveInvocation(repoRoot) {
      const entry = await resolveLocalPackageBin(repoRoot, "knip", "knip");
      return { entry, args: ["--config", "tools/quality/knip.json"] };
    },
  },
  {
    label: "check:dup（重复率）",
    howToFix: "请按上方列出的片段位置抽离共用函数，消除超标的重复代码。",
    async resolveInvocation(repoRoot) {
      const entry = await resolveLocalRepoScript(repoRoot, "tools/quality/check-dup.ts");
      return { entry, args: [] };
    },
  },
  {
    label: "check:layout（目录布局）",
    howToFix: "请按 check:layout 列出的路径调整位置、起名或在白名单补齐登记。",
    async resolveInvocation(repoRoot) {
      const entry = await resolveLocalRepoScript(repoRoot, "tools/layout/check-layout.ts");
      return { entry, args: [] };
    },
  },
  {
    label: "check:glossary（词汇）",
    howToFix: "请打开上方列出的文件与行号，对照 GLOSSARY.md 把禁用说法换成正式词。",
    async resolveInvocation(repoRoot) {
      const entry = await resolveLocalRepoScript(repoRoot, "tools/docs/glossary/check-glossary.ts");
      return { entry, args: [] };
    },
  },
  {
    label: "check:deps（模块依赖边界）",
    howToFix: "请按 depcruise 列出的引用链拆断越界导入或循环引用。",
    async resolveInvocation(repoRoot) {
      const entry = await resolveLocalPackageBin(repoRoot, "dependency-cruiser", "depcruise");
      return {
        entry,
        args: ["--config", ".dependency-cruiser.mjs", "--output-type", "err-long", "apps", "packages", "tools"],
      };
    },
  },
  {
    label: "tsc（根类型检查）",
    howToFix: "请按上方 tsc 报出的文件与行号修好根工程（tsconfig.json）的类型不匹配。",
    async resolveInvocation(repoRoot) {
      const entry = await resolveLocalPackageBin(repoRoot, "typescript", "tsc");
      return { entry, args: ["--noEmit"] };
    },
  },
  {
    label: "tsc（看板 apps/board 类型检查）",
    howToFix: "请按上方 tsc 报出的文件与行号修好看板（apps/board/tsconfig.json）的类型不匹配。",
    async resolveInvocation(repoRoot) {
      const entry = await resolveLocalPackageBin(repoRoot, "typescript", "tsc");
      return { entry, args: ["-p", "apps/board/tsconfig.json", "--noEmit"] };
    },
  },
];

function formatSeconds(durationSec: number): string {
  return `${durationSec.toFixed(2)}s`;
}

function resolveRepoPrefixes(repoRoot: string): readonly string[] {
  const dirs = new Set<string>([resolve(repoRoot)]);
  try {
    dirs.add(realpathSync(repoRoot));
  } catch (err: unknown) {
    if (!isEnoentError(err)) {
      throw err;
    }
  }
  const prefixes: string[] = [];
  for (const dir of dirs) {
    const clean = dir.replace(/[\\/]+$/u, "");
    if (clean.length > 0) {
      prefixes.push(`file://${clean}/`, `${clean}/`, `${clean}\\`);
    }
  }
  return prefixes.sort((a, b) => b.length - a.length);
}

function stripRepoPrefixes(output: string, prefixes: readonly string[]): string {
  let normalized = output;
  for (const prefix of prefixes) {
    normalized = normalized.replaceAll(prefix, "");
  }
  return normalized;
}

function isIgnoredLocation(loc: string): boolean {
  const pathOnly = loc.replace(/(?::\d+(?::\d+)?|\(\d+,\d+\))$/u, "");
  const segments = pathOnly.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return true;
  }
  return segments.includes("node_modules") || segments.includes(".git");
}

function extractFileLocations(output: string, repoPrefixes: readonly string[]): readonly string[] {
  const normalized = stripRepoPrefixes(stripVTControlCharacters(output), repoPrefixes);
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of normalized.matchAll(FILE_LOCATION_RE)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const loc = raw.startsWith("./") ? raw.slice(2) : raw;
    if (isIgnoredLocation(loc) || seen.has(loc)) continue;
    seen.add(loc);
    found.push(loc);
    if (found.length >= 8) {
      break;
    }
  }
  return found;
}

function formatLocationSummary(locations: readonly string[]): string {
  return locations.length > 0 ? locations.join("  ") : "未从子进程输出中提取到具体文件路径，请查看上方输出";
}

function indentMultiline(text: string): string {
  return text
    .split(/\r?\n/u)
    .map((line) => `  ${line}`)
    .join("\n");
}

function reportStepOutcome(record: CompletedStepRecord): void {
  const { definition, outcome, locations } = record;
  const elapsed = formatSeconds(outcome.durationSec);
  if (outcome.ok) {
    const note = outcome.skipped
      ? "跟 origin/main 分叉以来没有改过可检查的代码文件，跳过"
      : "通过";
    process.stdout.write(`[check-push] ✓ ${definition.label} ${note}（${elapsed}）\n`);
    return;
  }

  process.stderr.write(`[check-push] ✗ ${definition.label} 未通过（${outcome.detail}，耗时 ${elapsed}）\n`);
  if (outcome.output.length > 0) {
    process.stderr.write(`${indentMultiline(outcome.output)}\n`);
  }
  process.stderr.write(`  涉及位置 -> ${formatLocationSummary(locations)}\n`);
  process.stderr.write(`  怎么修 -> ${definition.howToFix}\n`);
}

function normalizeExitCode(records: readonly CompletedStepRecord[]): number {
  const failed = records.filter((item) => !item.outcome.ok);
  if (failed.length === 0) {
    return 0;
  }
  const allLaunchFailures = failed.every(
    (item) => !item.outcome.ok && item.outcome.failureKind === "launch",
  );
  if (allLaunchFailures) {
    return LAUNCH_FAILURE_EXIT_CODE;
  }
  if (failed.length === 1) {
    const only = failed[0];
    if (
      only !== undefined &&
      !only.outcome.ok &&
      only.outcome.exitCode !== null &&
      only.outcome.exitCode > 0 &&
      only.outcome.exitCode <= 255 &&
      only.outcome.exitCode !== TIMEOUT_EXIT_CODE &&
      only.outcome.exitCode !== LAUNCH_FAILURE_EXIT_CODE
    ) {
      return only.outcome.exitCode;
    }
  }
  return 1;
}

async function runAllSteps(
  repoRoot: string,
  changedExistingFiles: readonly string[],
  supervisor: ProcessGroupSupervisor,
): Promise<readonly CompletedStepRecord[]> {
  const repoPrefixes = resolveRepoPrefixes(repoRoot);
  return Promise.all(
    CHECK_STEP_DEFINITIONS.map(async (definition): Promise<CompletedStepRecord> => {
      const outcome = await spawnNodeStep({
        repoRoot,
        supervisor,
        resolveInvocation: () => definition.resolveInvocation(repoRoot, changedExistingFiles),
      });
      const locations = outcome.ok ? [] : extractFileLocations(outcome.output, repoPrefixes);
      return { definition, outcome, locations };
    }),
  );
}

function printFinalSummary(records: readonly CompletedStepRecord[], totalElapsedSec: number): void {
  const failed = records.filter((item) => !item.outcome.ok);
  const totalText = formatSeconds(totalElapsedSec);
  if (failed.length === 0) {
    process.stdout.write(
      `[check-push] ✓ 全部 ${String(records.length)} 步检查通过（总耗时 ${totalText}）。\n`,
    );
    return;
  }

  process.stderr.write(
    `\n[check-push] 汇总：共 ${String(failed.length)}/${String(records.length)} 步检查未通过（总耗时 ${totalText}）：\n`,
  );
  for (const item of failed) {
    if (!item.outcome.ok) {
      const stepTime = formatSeconds(item.outcome.durationSec);
      process.stderr.write(
        `- ${item.definition.label}（${item.outcome.detail}，耗时 ${stepTime}）\n` +
          `  涉及位置 -> ${formatLocationSummary(item.locations)}\n` +
          `  怎么修 -> ${item.definition.howToFix}\n`,
      );
    }
  }
}

async function runCli(): Promise<void> {
  if (!existsSync(join(REPO_ROOT, "node_modules"))) {
    process.stderr.write("[check-push] 没装依赖（缺少 node_modules），跳过推送前检查，GitHub 上还会查。\n");
    process.exitCode = LAUNCH_FAILURE_EXIT_CODE;
    return;
  }

  const totalStart = performance.now();
  const gitScope = await inspectPushGitScope(REPO_ROOT);
  if (!gitScope.ok) {
    process.stderr.write(`${gitScope.message}\n`);
    process.exitCode = 1;
    return;
  }

  if (gitScope.hasUncommittedChanges) {
    process.stdout.write(
      "[check-push] 检测到工作目录有未提交改动：eslint 查跟 origin/main 分叉后已提交与未提交的现存代码文件，目录布局只查 git 跟踪的文件（新文件要先 git add 才查得到），其余步骤查盘上现有文件；推送只会推出已提交的内容（只读预检完成）。\n",
    );
  }

  const supervisor = createProcessGroupSupervisor();
  try {
    const records = await runAllSteps(REPO_ROOT, gitScope.changedExistingFiles, supervisor);
    for (const record of records) {
      reportStepOutcome(record);
    }
    const totalElapsedSec = (performance.now() - totalStart) / 1000;
    printFinalSummary(records, totalElapsedSec);
    process.exitCode = normalizeExitCode(records);
  } finally {
    supervisor.dispose();
  }
}

runCliIfMain(import.meta.url, "推送前快速静态与类型检查", runCli);
