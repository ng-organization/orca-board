import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  GitTrackedFilesSchema,
  RepoRelativePathSchema,
  compareCodeUnitOrder,
  formatUnknownError,
  listGitTrackedFiles,
  readRepoTrackedFileText,
  runCliIfMain,
} from "../quality/check-shared.ts";
import { checkLegacyTestLists } from "../quality/legacy-tests/legacy-test-lists.ts";
import { readMergeBaseFileText } from "../quality/legacy-tests/merge-base-file.ts";
import { checkOpenedBlockLayouts } from "./block-layout-check.ts";
import {
  ALLOWED_APPS,
  ALLOWED_PACKAGES,
  ALLOWED_ROOT_DIRS,
  ALLOWED_ROOT_FILES,
  WORKSPACE_PACKAGES,
  checkDisallowedTestSuffixViolation,
  checkI18nSubtreeViolation,
  suggestDestinationForRootDir,
  suggestDestinationForRootFile,
  validatePackageExportsMap,
} from "./layout-rules.ts";

export {
  ALLOWED_APPS,
  ALLOWED_PACKAGES,
  ALLOWED_ROOT_DIRS,
  ALLOWED_ROOT_FILES,
  GitTrackedFilesSchema,
  RepoRelativePathSchema,
  WORKSPACE_PACKAGES,
};

const PackageJsonObjectSchema = z.record(z.string(), z.unknown());

export interface LayoutViolation {
  readonly path: string;
  readonly message: string;
}

export interface LayoutCheckSource {
  readonly listTrackedFiles: () => Promise<readonly string[]>;
  readonly readTrackedFileText: (filePath: string) => Promise<string | null>;
  /** HEAD 跟 origin/main 分叉点上那份文件的内容，那时没有这个文件给 null；不传就不跟基准比。 */
  readonly readBaselineFileText?: (filePath: string) => Promise<string | null>;
}

export interface LayoutCheckResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly violations: readonly LayoutViolation[];
}

interface DirSummary {
  count: number;
  samplePath: string;
}

function recordUnknownDir(
  map: Map<string, DirSummary>,
  dirName: string,
  filePath: string,
): void {
  const existing = map.get(dirName);
  if (existing === undefined) {
    map.set(dirName, { count: 1, samplePath: filePath });
  } else {
    existing.count += 1;
  }
}

function checkScopedWorkspacePath(
  filePath: string,
  segments: readonly string[],
  allowedSet: ReadonlySet<string>,
  unknownMap: Map<string, DirSummary>,
  looseMessage: string,
  violations: LayoutViolation[],
): void {
  const second = segments[1];
  if (second === undefined) return;
  if (segments.length === 2) {
    violations.push({ path: filePath, message: looseMessage });
  } else if (!allowedSet.has(second)) {
    recordUnknownDir(unknownMap, second, filePath);
  }
}

function appendDirViolations(
  map: ReadonlyMap<string, DirSummary>,
  format: (name: string, info: DirSummary) => LayoutViolation,
  violations: LayoutViolation[],
): void {
  for (const name of [...map.keys()].sort(compareCodeUnitOrder)) {
    const info = map.get(name);
    if (info !== undefined) {
      violations.push(format(name, info));
    }
  }
}

function collectUnknownDirViolations(
  unknownRootDirs: ReadonlyMap<string, DirSummary>,
  unknownAppsDirs: ReadonlyMap<string, DirSummary>,
  unknownPackagesDirs: ReadonlyMap<string, DirSummary>,
  violations: LayoutViolation[],
): void {
  appendDirViolations(
    unknownRootDirs,
    (dir, info) => ({
      path: `${dir}/`,
      message: suggestDestinationForRootDir(dir, info.count, info.samplePath),
    }),
    violations,
  );
  appendDirViolations(
    unknownAppsDirs,
    (app, info) => ({
      path: `apps/${app}/`,
      message: `apps/ 下未登记应用目录 "apps/${app}/"（含 ${String(info.count)} 个文件，例如 ${info.samplePath}）；已登记应用只有 apps/server、apps/board、apps/cli，请移入对应目录（见 docs/adr/0012-code-standards-layout-docs.md）。`,
    }),
    violations,
  );
  appendDirViolations(
    unknownPackagesDirs,
    (pkg, info) => ({
      path: `packages/${pkg}/`,
      message: `packages/ 下未登记共用包目录 "packages/${pkg}/"（含 ${String(info.count)} 个文件，例如 ${info.samplePath}）；已登记共用包只有 packages/contract、packages/host-runtime、packages/i18n、packages/charters、packages/leak-scan、packages/outbound-args，请移入对应目录（见 docs/adr/0012-code-standards-layout-docs.md）。`,
    }),
    violations,
  );
}

function checkFileNamingConventions(
  filePath: string,
  violations: LayoutViolation[],
): void {
  const suffixMsg = checkDisallowedTestSuffixViolation(filePath);
  if (suffixMsg !== null) violations.push({ path: filePath, message: suffixMsg });
  const i18nMsg = checkI18nSubtreeViolation(filePath);
  if (i18nMsg !== null) violations.push({ path: filePath, message: i18nMsg });
}

function checkRootAndWorkspacePaths(
  sortedFiles: readonly string[],
): LayoutViolation[] {
  const violations: LayoutViolation[] = [];
  const unknownRootDirs = new Map<string, DirSummary>();
  const unknownAppsDirs = new Map<string, DirSummary>();
  const unknownPackagesDirs = new Map<string, DirSummary>();

  for (const filePath of sortedFiles) {
    checkFileNamingConventions(filePath, violations);
    const segments = filePath.split("/");
    const top = segments[0];
    if (top === undefined) continue;
    if (segments.length === 1) {
      if (!ALLOWED_ROOT_FILES.has(top)) {
        violations.push({ path: filePath, message: suggestDestinationForRootFile(top) });
      }
      continue;
    }
    if (!ALLOWED_ROOT_DIRS.has(top)) {
      recordUnknownDir(unknownRootDirs, top, filePath);
      continue;
    }
    if (top === "apps") {
      checkScopedWorkspacePath(
        filePath,
        segments,
        ALLOWED_APPS,
        unknownAppsDirs,
        "apps/ 下不能直接放游离文件；请移入已登记的应用目录（apps/server、apps/board、apps/cli）或移到 docs/。",
        violations,
      );
    } else if (top === "packages") {
      checkScopedWorkspacePath(
        filePath,
        segments,
        ALLOWED_PACKAGES,
        unknownPackagesDirs,
        "packages/ 下不能直接放游离文件；请移入已登记的共用包目录（packages/contract、packages/host-runtime、packages/i18n、packages/charters、packages/leak-scan、packages/outbound-args）或移到 docs/。",
        violations,
      );
    }
  }

  collectUnknownDirViolations(unknownRootDirs, unknownAppsDirs, unknownPackagesDirs, violations);
  return violations;
}

async function checkSinglePackageExports(
  pkgDir: string,
  trackedSet: ReadonlySet<string>,
  source: LayoutCheckSource,
): Promise<LayoutViolation | null> {
  const pkgJsonPath = `${pkgDir}/package.json`;
  if (!trackedSet.has(pkgJsonPath)) {
    return {
      path: pkgJsonPath,
      message: `缺少 ${pkgJsonPath}；请按 ADR 0012 创建该子包的 package.json，并在 "exports" 中只暴露单一入口（如 { ".": "./src/index.ts" }）。`,
    };
  }
  const rawText = await source.readTrackedFileText(pkgJsonPath);
  if (rawText === null) {
    return {
      path: pkgJsonPath,
      message: `无法读取 ${pkgJsonPath}；请确认该文件存在且为合法 UTF-8 JSON。`,
    };
  }
  let pkgJson: Record<string, unknown>;
  try {
    pkgJson = parseJson(rawText, PackageJsonObjectSchema);
  } catch (err: unknown) {
    return {
      path: pkgJsonPath,
      message: `${pkgJsonPath} 不是合法 JSON 对象（${formatUnknownError(err)}）；请修正后重试。`,
    };
  }
  const parsedExports = validatePackageExportsMap(pkgDir, pkgJson["exports"]);
  if (!parsedExports.ok) {
    return {
      path: pkgJsonPath,
      message: `${pkgJsonPath} 的 "exports" 不符合「只露入口」规范（${parsedExports.detail}）；请改为仅含 "." 的对象（例如 { ".": "./src/index.ts" }）。`,
    };
  }
  for (const [exportKey, entryTarget] of parsedExports.entries) {
    const entryRepoPath = `${pkgDir}/${entryTarget.slice(2)}`;
    if (!trackedSet.has(entryRepoPath)) {
      return {
        path: pkgJsonPath,
        message: `${pkgJsonPath} 的 exports["${exportKey}"] 指向 "${entryTarget}"，但仓库中未跟踪 ${entryRepoPath}；请创建该入口文件并纳入 git 跟踪。`,
      };
    }
  }
  return null;
}

export async function checkLayout(
  source: LayoutCheckSource,
): Promise<LayoutCheckResult> {
  const trackedFiles = GitTrackedFilesSchema.parse(await source.listTrackedFiles());
  const sortedFiles = [...trackedFiles].sort(compareCodeUnitOrder);
  const trackedSet = new Set(sortedFiles);

  const violations = checkRootAndWorkspacePaths(sortedFiles);
  for (const pkgDir of WORKSPACE_PACKAGES) {
    const violation = await checkSinglePackageExports(pkgDir, trackedSet, source);
    if (violation !== null) violations.push(violation);
  }
  violations.push(...(await checkOpenedBlockLayouts(sortedFiles, source.readTrackedFileText)));
  violations.push(...(await checkLegacyTestLists(sortedFiles, source.readTrackedFileText, source.readBaselineFileText)));
  violations.sort((a, b) => compareCodeUnitOrder(a.path, b.path));

  return { ok: violations.length === 0, checkedFiles: sortedFiles.length, violations };
}

export function createDefaultSource(cwd: string): LayoutCheckSource {
  return {
    listTrackedFiles: () => listGitTrackedFiles(cwd),
    readTrackedFileText: (filePath) =>
      readRepoTrackedFileText(cwd, filePath, { fatalUtf8: true }),
    readBaselineFileText: (filePath) => readMergeBaseFileText(cwd, filePath),
  };
}

export function formatViolationReport(
  violations: readonly LayoutViolation[],
): string {
  return violations.map((v) => `${v.path}: ${v.message}`).join("\n");
}

async function runCli(): Promise<void> {
  const result = await checkLayout(createDefaultSource(process.cwd()));
  if (!result.ok) {
    process.stderr.write(
      `目录骨架与白名单检查未通过，共 ${String(result.violations.length)} 处问题：\n${formatViolationReport(result.violations)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `目录骨架与白名单检查通过：已核对 ${String(result.checkedFiles)} 个跟踪文件与 ${String(WORKSPACE_PACKAGES.length)} 个子包入口配置。\n`,
  );
}

runCliIfMain(import.meta.url, "目录骨架与白名单检查", runCli);
