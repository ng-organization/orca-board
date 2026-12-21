import {
  GitTrackedFilesSchema,
  RepoRelativePathSchema,
  compareCodeUnitOrder,
  listGitWorkspaceFiles,
  readRepoTrackedFileText,
  runCliIfMain,
} from "../../quality/check-shared.ts";
import { checkDisallowedTestSuffixViolation } from "../../layout/layout-rules.ts";
import {
  checkBilingualGuides,
  checkReadmePair,
  type DocsCheckSource,
  type DocsViolation,
} from "./bilingual.ts";
import { checkInstallUrlPlaceholders } from "./install-url.ts";
import {
  MAX_INSTRUCTION_LINES,
  checkInstructionFileLimit,
  type ExpandedInstructionReport,
} from "./instruction-lines.ts";

export {
  GitTrackedFilesSchema,
  MAX_INSTRUCTION_LINES,
  RepoRelativePathSchema,
  type DocsCheckSource,
  type DocsViolation,
  type ExpandedInstructionReport,
};

export interface DocsCheckResult {
  readonly ok: boolean;
  readonly pairedGuideCount: number;
  readonly instructionReports: readonly ExpandedInstructionReport[];
  readonly violations: readonly DocsViolation[];
}

const CHARTER_FILE_PATTERN = /\.(?:md|txt|ya?ml)$/u;

function collectInstructionTargets(
  sortedFiles: readonly string[],
  violations: DocsViolation[],
): readonly string[] {
  const targets: string[] = ["AGENTS.md"];
  if (sortedFiles.includes("CLAUDE.md")) {
    targets.push("CLAUDE.md");
  }
  for (const filePath of sortedFiles) {
    if (!filePath.startsWith("packages/charters/")) continue;
    const suffixMsg = checkDisallowedTestSuffixViolation(filePath);
    if (suffixMsg !== null) {
      violations.push({ file: filePath, line: 1, message: suffixMsg });
      continue;
    }
    if (filePath === "packages/charters/package.json") continue;
    if (/^packages\/charters\/src\/.+\.ts$/u.test(filePath)) continue;
    if (/\.test\.[^/]+$/u.test(filePath)) continue;
    if (CHARTER_FILE_PATTERN.test(filePath)) {
      targets.push(filePath);
      continue;
    }
    violations.push({
      file: filePath,
      line: 1,
      message: `packages/charters/ 下出现未登记的章程文件后缀 "${filePath}"；章程源文件只允许 .md、.txt、.yml、.yaml（代码请放 packages/charters/src/*.ts，不许在章程目录放脚本或其他未登记格式，见 docs/adr/0008-role-charters.md）。`,
    });
  }
  return targets;
}

export async function checkDocs(source: DocsCheckSource): Promise<DocsCheckResult> {
  const sortedFiles = [...GitTrackedFilesSchema.parse(await source.listFiles())].sort(
    compareCodeUnitOrder,
  );
  const violations: DocsViolation[] = [];

  await checkReadmePair(source, violations);
  const pairedGuideCount = await checkBilingualGuides(sortedFiles, source, violations);
  await checkInstallUrlPlaceholders(sortedFiles, source, violations);

  const instructionTargets = collectInstructionTargets(sortedFiles, violations);
  const instructionReports: ExpandedInstructionReport[] = [];
  for (const target of instructionTargets) {
    const report = await checkInstructionFileLimit(target, source, violations);
    if (report !== null) {
      instructionReports.push(report);
    }
  }

  violations.sort((a, b) =>
    a.file !== b.file ? compareCodeUnitOrder(a.file, b.file) : a.line - b.line,
  );
  return {
    ok: violations.length === 0,
    pairedGuideCount,
    instructionReports,
    violations,
  };
}

export function createDefaultSource(cwd: string): DocsCheckSource {
  return {
    listFiles: () => listGitWorkspaceFiles(cwd),
    readFileText: (filePath) =>
      readRepoTrackedFileText(cwd, filePath, { fatalUtf8: true }),
  };
}

export function formatViolationReport(violations: readonly DocsViolation[]): string {
  return violations.map((v) => `${v.file}:${String(v.line)}: ${v.message}`).join("\n");
}

async function runCli(): Promise<void> {
  const result = await checkDocs(createDefaultSource(process.cwd()));
  if (!result.ok) {
    process.stderr.write(
      `文档与常读说明检查未通过，共 ${String(result.violations.length)} 处问题：\n${formatViolationReport(result.violations)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  const summary = result.instructionReports
    .map((r) => `${r.file}(${String(r.expandedLines)}/${String(MAX_INSTRUCTION_LINES)}行)`)
    .join("、");
  process.stdout.write(
    `文档与常读说明检查通过：已核对 README 双语互链、${String(result.pairedGuideCount)} 组 docs/guide/ 指南对齐，常读说明：${summary}。\n`,
  );
}

runCliIfMain(import.meta.url, "文档与常读说明检查", runCli);
