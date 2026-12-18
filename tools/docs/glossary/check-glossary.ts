import {
  compareCodeUnitOrder, formatUnknownError, listGitWorkspaceFiles, readRepoTrackedFileText, runCliIfMain,
} from "../../quality/check-shared.ts";
import { scanCodeContent, scanHtmlContent } from "./code-html-scanners.ts";
import { createGitBaseFileReader, resolveExplicitGlossaryBase, resolveHistoricalSkipLines } from "./history-skip.ts";
import { classifyScanTarget, parseGlossary } from "./parser.ts";
import { scanMarkdownContent, scanYamlTemplateContent } from "./text-scanners.ts";
import {
  DEFAULT_GLOSSARY_PATH, RESEARCH_DIR_PREFIX, RepoFileListSchema, RepoRelativePathSchema, ScannedFileContentSchema,
  type AvoidTermEntry, type FormalTermEntry, type GlossaryCheckResult, type GlossaryCheckSource,
  type GlossaryViolation, type ParsedGlossary, type ScanTargetKind,
} from "./types.ts";

export {
  DEFAULT_GLOSSARY_PATH, RESEARCH_DIR_PREFIX, RepoFileListSchema, RepoRelativePathSchema, ScannedFileContentSchema,
  classifyScanTarget, parseGlossary, scanCodeContent, scanHtmlContent, scanMarkdownContent, scanYamlTemplateContent,
  type AvoidTermEntry, type FormalTermEntry, type GlossaryCheckResult, type GlossaryCheckSource,
  type GlossaryViolation, type ParsedGlossary, type ScanTargetKind,
};

const GLOSSARY_CLI_USAGE = "用法：node tools/docs/glossary/check-glossary.ts [--base <git 提交>]";
const READ_CONCURRENCY = 32;

async function scanByTargetKind(
  targetKind: ScanTargetKind,
  filePath: string,
  content: string,
  glossary: ParsedGlossary,
  source: GlossaryCheckSource,
): Promise<readonly GlossaryViolation[]> {
  switch (targetKind) {
    case "glossary":
      return scanMarkdownContent(filePath, content, glossary, glossary.avoidDefinitionLines);
    case "markdown": {
      const skipLines = await resolveHistoricalSkipLines({ filePath, headContent: content, glossary, source });
      return scanMarkdownContent(filePath, content, glossary, skipLines);
    }
    case "yaml_template":
      return scanYamlTemplateContent(filePath, content, glossary);
    case "html":
      return scanHtmlContent(filePath, content, glossary);
    case "code":
      return scanCodeContent(filePath, content, glossary);
  }
}

function makeGlossaryReadFailure(glossaryPath: string, message: string): GlossaryCheckResult {
  return {
    ok: false,
    formalTermCount: 0,
    avoidTermCount: 0,
    checkedFileCount: 0,
    violations: [{ file: glossaryPath, line: 1, column: 1, message }],
  };
}

async function readGlossaryFile(
  glossaryPath: string,
  source: GlossaryCheckSource,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly result: GlossaryCheckResult }> {
  let rawGlossaryText: string | null;
  try {
    rawGlossaryText = await source.readFileText(glossaryPath);
  } catch (err: unknown) {
    return { ok: false, result: makeGlossaryReadFailure(glossaryPath, `读取词汇表失败：${formatUnknownError(err)}`) };
  }
  if (rawGlossaryText === null) {
    return {
      ok: false,
      result: makeGlossaryReadFailure(glossaryPath, `词汇表文件 ${glossaryPath} 不存在或不是可读文本文件`),
    };
  }
  return { ok: true, text: ScannedFileContentSchema.parse(rawGlossaryText) };
}

type TargetReadOutcome =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly violation: GlossaryViolation };

interface ScanTargetEntry {
  readonly filePath: string;
  readonly targetKind: ScanTargetKind;
}

async function readTargetFileContent(
  filePath: string,
  glossaryPath: string,
  glossaryText: string,
  source: GlossaryCheckSource,
): Promise<TargetReadOutcome> {
  if (filePath === glossaryPath) return { kind: "ok", text: glossaryText };
  try {
    const raw = await source.readFileText(filePath);
    return raw === null ? { kind: "missing" } : { kind: "ok", text: ScannedFileContentSchema.parse(raw) };
  } catch (err: unknown) {
    return {
      kind: "error",
      violation: { file: filePath, line: 1, column: 1, message: `读取待检文件失败：${formatUnknownError(err)}` },
    };
  }
}

async function readTargetEntriesConcurrently(
  entries: readonly ScanTargetEntry[],
  glossaryPath: string,
  glossaryText: string,
  source: GlossaryCheckSource,
): Promise<readonly TargetReadOutcome[]> {
  const outcomes = new Array<TargetReadOutcome>(entries.length);
  for (let start = 0; start < entries.length; start += READ_CONCURRENCY) {
    const batch = entries.slice(start, start + READ_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map((entry) => readTargetFileContent(entry.filePath, glossaryPath, glossaryText, source)),
    );
    for (let offset = 0; offset < batchResults.length; offset += 1) {
      const outcome = batchResults[offset];
      if (outcome !== undefined) outcomes[start + offset] = outcome;
    }
  }
  return outcomes;
}

async function scanTargetOutcomes(params: {
  readonly targets: readonly ScanTargetEntry[];
  readonly readOutcomes: readonly TargetReadOutcome[];
  readonly glossary: ParsedGlossary;
  readonly source: GlossaryCheckSource;
  readonly violations: GlossaryViolation[];
}): Promise<number> {
  let checkedFileCount = 0;
  for (let idx = 0; idx < params.targets.length; idx += 1) {
    const target = params.targets[idx];
    const readOutcome = params.readOutcomes[idx];
    if (target === undefined || readOutcome === undefined) continue;
    if (readOutcome.kind === "error") {
      params.violations.push(readOutcome.violation);
      continue;
    }
    if (readOutcome.kind === "missing") continue;
    checkedFileCount += 1;
    params.violations.push(
      ...(await scanByTargetKind(target.targetKind, target.filePath, readOutcome.text, params.glossary, params.source)),
    );
  }
  return checkedFileCount;
}

export async function checkGlossary(source: GlossaryCheckSource): Promise<GlossaryCheckResult> {
  const glossaryPath = RepoRelativePathSchema.parse(source.glossaryPath ?? DEFAULT_GLOSSARY_PATH);
  const loaded = await readGlossaryFile(glossaryPath, source);
  if (!loaded.ok) return loaded.result;

  const glossary = parseGlossary(glossaryPath, loaded.text);
  const violations: GlossaryViolation[] = [...glossary.violations];
  if (glossary.formalTerms.length === 0 || glossary.avoidTerms.length === 0) {
    return {
      ok: false,
      formalTermCount: glossary.formalTerms.length,
      avoidTermCount: glossary.avoidTerms.length,
      checkedFileCount: 0,
      violations,
    };
  }

  const allFiles = RepoFileListSchema.parse(await source.listRepoFiles());
  const uniqueSortedFiles = [...new Set([glossaryPath, ...allFiles])].sort(compareCodeUnitOrder);
  const targets: ScanTargetEntry[] = [];
  for (const filePath of uniqueSortedFiles) {
    const targetKind = classifyScanTarget(filePath, glossaryPath);
    if (targetKind !== null) targets.push({ filePath, targetKind });
  }

  const readOutcomes = await readTargetEntriesConcurrently(targets, glossaryPath, loaded.text, source);
  const checkedFileCount = await scanTargetOutcomes({ targets, readOutcomes, glossary, source, violations });

  return {
    ok: violations.length === 0,
    formalTermCount: glossary.formalTerms.length,
    avoidTermCount: glossary.avoidTerms.length,
    checkedFileCount,
    violations,
  };
}

export function createDefaultSource(
  cwd: string,
  glossaryPath = DEFAULT_GLOSSARY_PATH,
  baseCommit?: string,
): GlossaryCheckSource {
  return {
    glossaryPath,
    listRepoFiles: () => listGitWorkspaceFiles(cwd),
    readFileText: (filePath) => readRepoTrackedFileText(cwd, filePath, { fatalUtf8: true }),
    readBaseFileText: createGitBaseFileReader(cwd, baseCommit),
  };
}

function readGlossaryBaseArg(
  argv: readonly string[],
  pos: number,
): { readonly rawValue: string; readonly jump: number } {
  const current = argv[pos] ?? "";
  if (current.startsWith("--base=")) return { rawValue: current.slice("--base=".length), jump: 0 };
  const following = argv[pos + 1];
  if (following === undefined) throw new Error(`参数 --base 缺少取值；${GLOSSARY_CLI_USAGE}`);
  return { rawValue: following, jump: 1 };
}

export function parseGlossaryCliArgs(argv: readonly string[]): { readonly base?: string } {
  let explicitBase: string | undefined;
  for (let pos = 0; pos < argv.length; pos += 1) {
    const arg = argv[pos];
    if (arg === "--") continue;
    if (arg === "--base" || (arg !== undefined && arg.startsWith("--base="))) {
      if (explicitBase !== undefined) throw new Error(`参数 --base 重复传入；${GLOSSARY_CLI_USAGE}`);
      const parsed = readGlossaryBaseArg(argv, pos);
      explicitBase = parsed.rawValue;
      pos += parsed.jump;
      continue;
    }
    throw new Error(`未识别参数 "${arg ?? ""}"；${GLOSSARY_CLI_USAGE}`);
  }
  return explicitBase === undefined ? {} : { base: explicitBase };
}

export function formatViolationReport(violations: readonly GlossaryViolation[]): string {
  return violations.map((v) => `${v.file}:${String(v.line)}:${String(v.column)}: ${v.message}`).join("\n");
}

async function runCli(): Promise<void> {
  const cliOptions = parseGlossaryCliArgs(process.argv.slice(2));
  const cwd = process.cwd();
  const baseCommit =
    cliOptions.base !== undefined ? await resolveExplicitGlossaryBase(cwd, cliOptions.base) : undefined;
  const result = await checkGlossary(createDefaultSource(cwd, DEFAULT_GLOSSARY_PATH, baseCommit));
  if (!result.ok) {
    process.stderr.write(
      `词汇表「别说」的词检查未通过，共 ${String(result.violations.length)} 处问题：\n${formatViolationReport(result.violations)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `词汇表「别说」的词检查通过：已从 ${DEFAULT_GLOSSARY_PATH} 读入 ${String(result.formalTermCount)} 个正式词、${String(result.avoidTermCount)} 个「别说」词，扫描 ${String(result.checkedFileCount)} 个文件。\n`,
  );
}

runCliIfMain(import.meta.url, "词汇表「别说」的词检查", runCli);
