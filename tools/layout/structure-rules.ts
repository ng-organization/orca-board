import { compareCodeUnitOrder } from "../quality/check-shared.ts";
import { checkSubDirName, isTestFilePath, type LayoutRuleViolation } from "./naming-rules.ts";
import {
  checkBlockFilesNamingAndTests,
  isTestForbiddenRootDir,
  type DirTreeIndex,
} from "./test-placement-rules.ts";
import {
  CHECK_TOPIC_NAME_SET,
  DISALLOWED_TECH_DIRS,
  EXTERNAL_SYSTEM_NAME_SET,
  FEATURE_NAME_SET,
  SERVER_LAYER_DIRS,
  SPECIAL_SUBDIRS,
  TESTING_SUBDIR_NAME_SET,
  TOOLS_ROOT_ENTRY_DIR_SET,
  getAllowedEntryFilesForDir,
  isSingleFeaturePackage,
} from "./vocabulary.ts";

const DISPERSED_DOC_RE = /^(?:readme|agents|claude)\.md$/iu;

export function getBlockCodeRoot(block: string): string {
  return block === "tools" ? "tools" : `${block}/src`;
}

function addSubdirEntry(subdirsMap: Map<string, Set<string>>, parent: string, child: string): void {
  let subs = subdirsMap.get(parent);
  if (subs === undefined) {
    subs = new Set<string>();
    subdirsMap.set(parent, subs);
  }
  subs.add(child);
}

function buildDirIndex(block: string, blockFiles: readonly string[]): DirTreeIndex {
  const codeRoot = getBlockCodeRoot(block);
  const prefix = `${codeRoot}/`;
  const filesMap = new Map<string, string[]>();
  const subdirsMap = new Map<string, Set<string>>();
  const dirSet = new Set<string>();

  for (const filePath of blockFiles) {
    if (!filePath.startsWith(prefix)) continue;
    const segments = filePath.slice(prefix.length).split("/");
    let current = codeRoot;
    dirSet.add(current);
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (seg === undefined) continue;
      addSubdirEntry(subdirsMap, current, seg);
      current = `${current}/${seg}`;
      dirSet.add(current);
    }
    let dirFiles = filesMap.get(current);
    if (dirFiles === undefined) {
      dirFiles = [];
      filesMap.set(current, dirFiles);
    }
    dirFiles.push(filePath);
  }

  return {
    codeRoot,
    filesByDir: filesMap,
    subdirsByDir: subdirsMap,
    allDirs: [...dirSet].sort(compareCodeUnitOrder),
  };
}

function checkDispersedDocs(blockFiles: readonly string[], violations: LayoutRuleViolation[]): void {
  for (const filePath of blockFiles) {
    const fileName = filePath.slice(filePath.lastIndexOf("/") + 1);
    if (!DISPERSED_DOC_RE.test(fileName)) continue;
    violations.push({
      path: filePath,
      message: `程序、共用包和检查工具目录内不准放分散的说明文件（${fileName}）；请删除 "${filePath}"，对外指南移到 docs/guide/，设计约定记到 docs/decisions.md，术语写进 GLOSSARY.md（见 docs/adr/0012-code-standards-layout-docs.md）。`,
    });
  }
}

interface VocabScope {
  readonly parentDir: string;
  readonly allowed: ReadonlySet<string>;
  readonly kindLabel: string;
  readonly placeholder: string;
}

function getVocabularyScopes(block: string): readonly VocabScope[] {
  if (block === "apps/server") {
    const featureSet = new Set([...FEATURE_NAME_SET, ...SPECIAL_SUBDIRS]);
    return [
      {
        parentDir: "apps/server/src",
        allowed: new Set([...SERVER_LAYER_DIRS, ...SPECIAL_SUBDIRS]),
        kindLabel: "后台分层（api / service / adapters / shared / testing）",
        placeholder: "apps/server/src/<分层>/",
      },
      { parentDir: "apps/server/src/api", allowed: featureSet, kindLabel: "功能词表", placeholder: "apps/server/src/api/<功能>/" },
      { parentDir: "apps/server/src/service", allowed: featureSet, kindLabel: "功能词表", placeholder: "apps/server/src/service/<功能>/" },
      {
        parentDir: "apps/server/src/adapters",
        allowed: new Set([...EXTERNAL_SYSTEM_NAME_SET, ...SPECIAL_SUBDIRS]),
        kindLabel: "外部系统词表",
        placeholder: "apps/server/src/adapters/<外部系统>/",
      },
    ];
  }
  if (block === "tools") {
    return [
      {
        parentDir: "tools",
        allowed: new Set([...CHECK_TOPIC_NAME_SET, ...SPECIAL_SUBDIRS, ...TOOLS_ROOT_ENTRY_DIR_SET]),
        kindLabel: "检查主题词表",
        placeholder: "tools/<检查主题>/",
      },
      {
        parentDir: "tools/testing",
        allowed: TESTING_SUBDIR_NAME_SET,
        kindLabel: "测试工具子目录词表",
        placeholder: "tools/testing/<测试工具子目录>/",
      },
    ];
  }
  const allowed = isSingleFeaturePackage(block)
    ? new Set([...FEATURE_NAME_SET, "testing"])
    : new Set([...FEATURE_NAME_SET, ...SPECIAL_SUBDIRS]);
  return [{ parentDir: `${block}/src`, allowed, kindLabel: "功能词表", placeholder: `${block}/src/<功能>/` }];
}

function formatAcceptanceDirViolation(dirPath: string, destinationHint: string): LayoutRuleViolation {
  return {
    path: dirPath,
    message: `禁止按「谁写的」建 acceptance/ 文件夹；验收测试请移到被测文件旁（${destinationHint}）并按 <模块>.acceptance.test.ts 或 <模块>.acceptance.<种类>.test.ts（如 <模块>.acceptance.e2e.test.ts）起名（词表见 tools/layout/vocabulary.ts）。`,
  };
}

function formatFirstLevelDirViolation(scope: VocabScope, dirName: string): LayoutRuleViolation {
  const dirPath = `${scope.parentDir}/${dirName}`;
  if (DISALLOWED_TECH_DIRS.has(dirName)) {
    return {
      path: dirPath,
      message: `禁止按技术分类建文件夹 "${dirName}/"；请按功能拆分并移入 ${scope.placeholder}（可用功能名见 tools/layout/vocabulary.ts）。`,
    };
  }
  if (dirName === "acceptance") {
    return formatAcceptanceDirViolation(dirPath, scope.placeholder);
  }
  return {
    path: dirPath,
    message: `文件夹 "${dirName}/" 不在${scope.kindLabel}中；请改名为词表内已有名称并移入 ${scope.placeholder}，确属新功能时请先在 tools/layout/vocabulary.ts 登记。`,
  };
}

function checkScopedSubdirs(
  scopes: readonly VocabScope[],
  index: DirTreeIndex,
  violations: LayoutRuleViolation[],
): void {
  for (const scope of scopes) {
    const subs = index.subdirsByDir.get(scope.parentDir);
    if (subs === undefined) continue;
    for (const dirName of [...subs].sort(compareCodeUnitOrder)) {
      if (!scope.allowed.has(dirName)) violations.push(formatFirstLevelDirViolation(scope, dirName));
    }
  }
}

function checkNestedDirChild(dirPath: string, dirName: string, codeRoot: string): LayoutRuleViolation | null {
  const childPath = `${dirPath}/${dirName}`;
  if (DISALLOWED_TECH_DIRS.has(dirName)) {
    return {
      path: childPath,
      message: `禁止按技术分类建文件夹 "${dirName}/"；请移入具体功能文件夹（如 ${codeRoot}/<功能>/，词表见 tools/layout/vocabulary.ts）。`,
    };
  }
  if (dirName === "acceptance") return formatAcceptanceDirViolation(childPath, `${dirPath}/`);
  return checkSubDirName(childPath, dirName);
}

function checkNestedSubdirs(
  scopeParents: ReadonlySet<string>,
  index: DirTreeIndex,
  violations: LayoutRuleViolation[],
): void {
  for (const dirPath of index.allDirs) {
    if (scopeParents.has(dirPath)) continue;
    const subs = index.subdirsByDir.get(dirPath);
    if (subs === undefined) continue;
    for (const dirName of [...subs].sort(compareCodeUnitOrder)) {
      const issue = checkNestedDirChild(dirPath, dirName, index.codeRoot);
      if (issue !== null) violations.push(issue);
    }
  }
}

function checkPackageRequiresFeatureDirs(block: string, index: DirTreeIndex, violations: LayoutRuleViolation[]): void {
  if (!block.startsWith("packages/") || isSingleFeaturePackage(block)) return;
  const srcDir = `${block}/src`;
  const subdirs = index.subdirsByDir.get(srcDir);
  if (subdirs !== undefined && subdirs.size > 0) return;
  const directFiles = index.filesByDir.get(srcDir) ?? [];
  const allowedEntries = getAllowedEntryFilesForDir(block, srcDir);
  const looseFiles = directFiles.filter((filePath) => !allowedEntries.has(filePath.slice(filePath.lastIndexOf("/") + 1)));
  if (looseFiles.length === 0) return;
  violations.push({
    path: srcDir,
    message: `共用包 "${srcDir}/" 下必须按功能分文件夹（发现 ${String(looseFiles.length)} 个直接平铺文件）；请将文件移入 ${srcDir}/<功能>/（可用功能名见 tools/layout/vocabulary.ts），若整个包仅为一个功能请在 tools/layout/vocabulary.ts 登记为单功能包。`,
  });
}

function checkLayerLooseFiles(
  block: string,
  codeRoot: string,
  dirPath: string,
  directFiles: readonly string[],
  violations: LayoutRuleViolation[],
): void {
  const allowedEntries = getAllowedEntryFilesForDir(block, dirPath);
  const entryDesc = allowedEntries.size > 0
    ? [...allowedEntries].sort(compareCodeUnitOrder).join("、")
    : "（无已登记入口）";
  for (const filePath of directFiles) {
    if (isTestFilePath(filePath) && isTestForbiddenRootDir(block, dirPath)) continue;
    if (allowedEntries.has(filePath.slice(filePath.lastIndexOf("/") + 1))) continue;
    violations.push({
      path: filePath,
      message: `目录 "${dirPath}/" 已有子文件夹，该层只准放已登记的入口文件（${entryDesc}）；请将 "${filePath}" 移入对应的功能文件夹（如 ${codeRoot}/<功能>/，词表与入口清单见 tools/layout/vocabulary.ts）。`,
    });
  }
}

function checkLayerEntries(block: string, index: DirTreeIndex, violations: LayoutRuleViolation[]): void {
  for (const dirPath of index.allDirs) {
    const directSubdirsCount = (index.subdirsByDir.get(dirPath) ?? new Set<string>()).size;
    if (directSubdirsCount === 0) continue;
    const directFiles = index.filesByDir.get(dirPath) ?? [];
    checkLayerLooseFiles(block, index.codeRoot, dirPath, directFiles, violations);
  }
}

export function checkBlockStructureAndNaming(block: string, blockFiles: readonly string[]): LayoutRuleViolation[] {
  const violations: LayoutRuleViolation[] = [];
  checkDispersedDocs(blockFiles, violations);
  const index = buildDirIndex(block, blockFiles);
  const scopes = getVocabularyScopes(block);
  checkScopedSubdirs(scopes, index, violations);
  checkNestedSubdirs(new Set(scopes.map((s) => s.parentDir)), index, violations);
  checkPackageRequiresFeatureDirs(block, index, violations);
  checkLayerEntries(block, index, violations);
  violations.push(...checkBlockFilesNamingAndTests(block, index));
  return violations;
}
