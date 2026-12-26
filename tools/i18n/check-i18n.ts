import { z } from "zod";
import {
  GitTrackedFilesSchema,
  RepoRelativePathSchema,
  compareCodeUnitOrder,
  listGitWorkspaceFiles,
  readRepoTrackedFileText,
  runCliIfMain,
} from "../quality/check-shared.ts";
import {
  formatPlaceholders,
  parseIndexModule,
  type I18nViolation,
  type ParsedMessageEntry,
} from "./ast-inspect.ts";
import { extractLocaleFeatures, getFeatureKeyPrefix, isDictionaryPart } from "./dictionary-files.ts";
import {
  checkDisallowedTestSuffixViolation,
  checkI18nSubtreeViolation,
} from "../layout/layout-rules.ts";
import { checkUnusedI18nKeys } from "./key-scan.ts";
import { parseDictionaryModule } from "./parser.ts";
import { checkProgramNameDeadKeys } from "./ui-copy-program-names.ts";
import { checkPairedUiCopyEntries } from "./ui-copy-rules.ts";
import { checkSlotDeadKeys } from "./ui-copy-slot-limits.ts";

export { GitTrackedFilesSchema, RepoRelativePathSchema, type I18nViolation };

const FileTextSchema = z.string();
const ZH_DIR_PREFIX = "packages/i18n/zh-CN/";
const EN_DIR_PREFIX = "packages/i18n/en/";
const HAN_CHAR_PATTERN = /\p{Script=Han}/u;

export interface I18nCheckSource {
  readonly listTrackedFiles: () => Promise<readonly string[]>;
  readonly readTrackedFileText: (filePath: string) => Promise<string | null>;
}

export interface I18nCheckResult {
  readonly ok: boolean;
  readonly featureFileCount: number;
  readonly keyCount: number;
  readonly scannedSourceFiles: number;
  readonly violations: readonly I18nViolation[];
}

async function checkIndexAggregation(
  indexPath: string,
  features: ReadonlyMap<string, string>,
  source: I18nCheckSource,
  violations: I18nViolation[],
): Promise<void> {
  const raw = await source.readTrackedFileText(indexPath);
  if (raw === null) {
    violations.push({
      file: indexPath,
      line: 1,
      message: `缺少汇总入口 ${indexPath}；请创建它并导入展开全部功能词典文件。`,
    });
    return;
  }
  const parsed = parseIndexModule(indexPath, FileTextSchema.parse(raw));
  violations.push(...parsed.violations);
  const listedFeatures = [...features.keys()].filter((feature) => !isDictionaryPart(feature));
  for (const feature of listedFeatures.sort(compareCodeUnitOrder)) {
    const importedId = parsed.featureToIdentifier.get(feature);
    if (importedId === undefined) {
      violations.push({
        file: indexPath,
        line: 1,
        message: `${indexPath} 未导入功能词典 "./${feature}.ts"；请导入并在汇总对象中展开。`,
      });
    } else if (!parsed.spreadIdentifiers.has(importedId)) {
      violations.push({
        file: indexPath,
        line: 1,
        message: `${indexPath} 已导入 "${importedId}" 但未在导出汇总对象中展开（...${importedId}）；请补上展开。`,
      });
    }
  }
}

function compareFeatureEntries(
  zhEntries: ReadonlyMap<string, ParsedMessageEntry>,
  enEntries: ReadonlyMap<string, ParsedMessageEntry>,
  zhPath: string,
  enPath: string,
  violations: I18nViolation[],
): void {
  for (const [key, zhEntry] of zhEntries.entries()) {
    const enEntry = enEntries.get(key);
    if (enEntry === undefined) {
      violations.push({
        file: enPath,
        line: 1,
        message: `英文词典缺少键 "${key}"（中文定义于 ${zhPath}:${String(zhEntry.line)}）；请在 ${enPath} 补齐翻译。`,
      });
      continue;
    }
    if (zhEntry.placeholders.join(",") !== enEntry.placeholders.join(",")) {
      violations.push({
        file: enPath,
        line: enEntry.line,
        message: `词条 "${key}" 占位符不一致：zh-CN 为 [${formatPlaceholders(zhEntry.placeholders)}]，en 为 [${formatPlaceholders(enEntry.placeholders)}]；请让两边占位符名称完全一致。`,
      });
    }
  }
  for (const [key, enEntry] of enEntries.entries()) {
    if (!zhEntries.has(key)) {
      violations.push({
        file: enPath,
        line: enEntry.line,
        message: `英文词典多出未在中文词典定义的键 "${key}"；请删除该多余键或同步补进 ${zhPath}。`,
      });
    }
    for (const branch of enEntry.branches) {
      if (HAN_CHAR_PATTERN.test(branch.text)) {
        violations.push({
          file: enPath,
          line: enEntry.line,
          message: `英文词典条目 "${key}" 含中文字符；请改为英文翻译。`,
        });
      }
    }
  }
}

async function checkPairedFeatureModule(
  feature: string,
  zhPath: string,
  enPath: string,
  source: I18nCheckSource,
  allZhKeys: Map<string, ParsedMessageEntry>,
  allEnKeys: Map<string, ParsedMessageEntry>,
  includeRepoRatchets: boolean,
  violations: I18nViolation[],
): Promise<void> {
  const [zhRaw, enRaw] = await Promise.all([
    source.readTrackedFileText(zhPath),
    source.readTrackedFileText(enPath),
  ]);
  if (zhRaw === null || enRaw === null) {
    violations.push({
      file: zhRaw === null ? zhPath : enPath,
      line: 1,
      message: `无法读取词典文件 ${zhRaw === null ? zhPath : enPath}；请确认文件存在且为合法 UTF-8 文本。`,
    });
    return;
  }
  const keyPrefix = getFeatureKeyPrefix(feature);
  const zhMod = parseDictionaryModule(zhPath, FileTextSchema.parse(zhRaw), keyPrefix);
  const enMod = parseDictionaryModule(enPath, FileTextSchema.parse(enRaw), keyPrefix);
  violations.push(...zhMod.violations, ...enMod.violations);
  compareFeatureEntries(zhMod.entries, enMod.entries, zhPath, enPath, violations);
  checkPairedUiCopyEntries(zhMod.entries, enMod.entries, violations, { includeRepoRatchets });
  for (const [key, entry] of zhMod.entries.entries()) {
    const prev = allZhKeys.get(key);
    if (prev !== undefined) {
      violations.push({
        file: entry.file,
        line: entry.line,
        message: `词典键 "${key}" 跨文件重复（首次出现于 ${prev.file}:${String(prev.line)}）；请去重。`,
      });
    } else {
      allZhKeys.set(key, entry);
    }
  }
  for (const [key, entry] of enMod.entries.entries()) {
    if (!allEnKeys.has(key)) {
      allEnKeys.set(key, entry);
    }
  }
}

function pairFeatureNames(
  zhFeatures: ReadonlyMap<string, string>,
  enFeatures: ReadonlyMap<string, string>,
  violations: I18nViolation[],
): readonly string[] {
  const paired: string[] = [];
  for (const feature of [...zhFeatures.keys()].sort(compareCodeUnitOrder)) {
    if (!enFeatures.has(feature)) {
      violations.push({
        file: `${EN_DIR_PREFIX}${feature}.ts`,
        line: 1,
        message: `缺少与 ${ZH_DIR_PREFIX}${feature}.ts 对应的英文词典文件 ${EN_DIR_PREFIX}${feature}.ts；请创建并导出对应翻译。`,
      });
    } else {
      paired.push(feature);
    }
  }
  for (const feature of [...enFeatures.keys()].sort(compareCodeUnitOrder)) {
    if (!zhFeatures.has(feature)) {
      violations.push({
        file: `${EN_DIR_PREFIX}${feature}.ts`,
        line: 1,
        message: `英文词典多出未在中文目录存在的功能文件 ${EN_DIR_PREFIX}${feature}.ts；请删除或补齐 ${ZH_DIR_PREFIX}${feature}.ts。`,
      });
    }
  }
  if (zhFeatures.size === 0 && enFeatures.size === 0) {
    violations.push({
      file: ZH_DIR_PREFIX,
      line: 1,
      message: "packages/i18n/zh-CN/ 与 packages/i18n/en/ 至少需要一个按功能拆分的文件（如 errors.ts、common.ts）。",
    });
  }
  return paired;
}

function checkI18nLayoutAndTestSuffixes(
  sortedFiles: readonly string[],
  violations: I18nViolation[],
): void {
  for (const filePath of sortedFiles) {
    if (filePath.startsWith("apps/") || filePath.startsWith("packages/")) {
      const suffixMsg = checkDisallowedTestSuffixViolation(filePath);
      if (suffixMsg !== null) violations.push({ file: filePath, line: 1, message: suffixMsg });
    }
    const i18nMsg = checkI18nSubtreeViolation(filePath);
    if (i18nMsg !== null) violations.push({ file: filePath, line: 1, message: i18nMsg });
  }
}

export async function checkI18n(
  source: I18nCheckSource,
  options?: { readonly checkDeadKeys?: boolean },
): Promise<I18nCheckResult> {
  const sortedFiles = [...GitTrackedFilesSchema.parse(await source.listTrackedFiles())].sort(
    compareCodeUnitOrder,
  );
  const violations: I18nViolation[] = [];
  checkI18nLayoutAndTestSuffixes(sortedFiles, violations);
  const zhFeatures = extractLocaleFeatures(sortedFiles, ZH_DIR_PREFIX, violations);
  const enFeatures = extractLocaleFeatures(sortedFiles, EN_DIR_PREFIX, violations);

  await checkIndexAggregation(`${ZH_DIR_PREFIX}index.ts`, zhFeatures, source, violations);
  await checkIndexAggregation(`${EN_DIR_PREFIX}index.ts`, enFeatures, source, violations);

  const checkDeadKeys = options?.checkDeadKeys === true;
  const pairedFeatures = pairFeatureNames(zhFeatures, enFeatures, violations);
  const allZhKeys = new Map<string, ParsedMessageEntry>();
  const allEnKeys = new Map<string, ParsedMessageEntry>();
  for (const feature of pairedFeatures) {
    const zhPath = zhFeatures.get(feature);
    const enPath = enFeatures.get(feature);
    if (zhPath !== undefined && enPath !== undefined) {
      await checkPairedFeatureModule(
        feature,
        zhPath,
        enPath,
        source,
        allZhKeys,
        allEnKeys,
        checkDeadKeys,
        violations,
      );
    }
  }
  if (checkDeadKeys) {
    checkSlotDeadKeys(allZhKeys, allEnKeys, violations);
    checkProgramNameDeadKeys(allZhKeys, allEnKeys, violations);
  }

  const scannedSourceFiles = await checkUnusedI18nKeys(
    sortedFiles,
    allZhKeys,
    (filePath) => source.readTrackedFileText(filePath),
    violations,
  );
  violations.sort((a, b) =>
    a.file !== b.file ? compareCodeUnitOrder(a.file, b.file) : a.line - b.line,
  );

  return {
    ok: violations.length === 0,
    featureFileCount: pairedFeatures.length,
    keyCount: allZhKeys.size,
    scannedSourceFiles,
    violations,
  };
}

export function createDefaultSource(cwd: string): I18nCheckSource {
  return {
    listTrackedFiles: () => listGitWorkspaceFiles(cwd),
    readTrackedFileText: (filePath) =>
      readRepoTrackedFileText(cwd, filePath, { fatalUtf8: true }),
  };
}

export function formatViolationReport(violations: readonly I18nViolation[]): string {
  return violations.map((v) => `${v.file}:${String(v.line)}: ${v.message}`).join("\n");
}

async function runCli(): Promise<void> {
  const result = await checkI18n(createDefaultSource(process.cwd()), { checkDeadKeys: true });
  if (!result.ok) {
    process.stderr.write(
      `双语词典检查未通过，共 ${String(result.violations.length)} 处问题：\n${formatViolationReport(result.violations)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `双语词典检查通过：已核对 ${String(result.featureFileCount)} 组功能词典文件、${String(result.keyCount)} 个键，扫描 ${String(result.scannedSourceFiles)} 个产品源码文件。\n`,
  );
}

runCliIfMain(import.meta.url, "双语词典检查", runCli);
