import { z } from "zod";

export const ALLOWED_ROOT_DIRS: ReadonlySet<string> = new Set([
  ".githooks",
  ".github",
  "apps",
  "docs",
  "packages",
  "tools",
]);

export const ALLOWED_ROOT_FILES: ReadonlySet<string> = new Set([
  ".dependency-cruiser.mjs",
  ".gitignore",
  ".gitleaks.toml",
  ".node-version",
  "AGENTS.md",
  "CLAUDE.md",
  "GLOSSARY.md",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
  "eslint.config.ts",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "tsconfig.json",
  "vitest.config.ts",
]);

export const ALLOWED_APPS: ReadonlySet<string> = new Set([
  "board",
  "cli",
  "server",
]);

export const ALLOWED_PACKAGES: ReadonlySet<string> = new Set([
  "charters",
  "contract",
  "host-runtime",
  "i18n",
  "leak-scan",
  "outbound-args",
]);

const ALLOWED_I18N_DIRS: ReadonlySet<string> = new Set([
  "src",
  "zh-CN",
  "en",
]);

const ALLOWED_I18N_FILES: ReadonlySet<string> = new Set([
  "package.json",
]);

const DISALLOWED_TEST_SUFFIX_PATTERN =
  /(?:^|\/)[^/]+\.(?:spec|specs|tests)\.[^/]+$/u;

export function checkDisallowedTestSuffixViolation(filePath: string): string | null {
  if (!DISALLOWED_TEST_SUFFIX_PATTERN.test(filePath)) return null;
  return `全仓只认 *.test.* 测试后缀（Vitest 与检查规则均不认 *.spec.*）；请将 "${filePath}" 改名为 *.test.*（见 vitest.config.ts）。`;
}

export function checkI18nSubtreeViolation(filePath: string): string | null {
  if (!filePath.startsWith("packages/i18n/")) return null;
  const segments = filePath.split("/");
  const third = segments[2];
  if (third === undefined) return null;
  if (segments.length === 3) {
    return ALLOWED_I18N_FILES.has(third)
      ? null
      : `packages/i18n/ 根下只允许放 package.json，未登记文件 "${filePath}" 请移入 src/、zh-CN/ 或 en/。`;
  }
  return ALLOWED_I18N_DIRS.has(third)
    ? null
    : `packages/i18n/ 下只允许有 src/、zh-CN/、en/ 三个子目录与 package.json，未登记路径 "${filePath}" 请移入对应目录。`;
}

export const WORKSPACE_PACKAGES: readonly string[] = [
  "apps/board",
  "apps/cli",
  "apps/server",
  "packages/charters",
  "packages/contract",
  "packages/host-runtime",
  "packages/i18n",
  "packages/leak-scan",
  "packages/outbound-args",
];

const ExportsObjectSchema = z.record(z.string(), z.unknown());

const EntryTargetSchema = z
  .string()
  .min(1)
  .refine((target) => {
    if (!target.startsWith("./src/")) return false;
    if (target.includes("*") || target.includes("\\") || target.includes("\0")) return false;
    const segments = target.slice(2).split("/");
    return !segments.some((seg) => seg.length === 0 || seg === "." || seg === "..");
  }, '入口路径必须是 "./src/..." 且不含通配符或越界段');

/**
 * 按子包目录精准白名单放行的额外子路径导出（照决定第 70 条，带 check-adjustment）：
 * - packages/contract 允许 "./session-quota-leaf" -> "./src/quota/session-quota-record.ts"，
 *   专用于无 zod 冷启动的状态栏桥接（#972 / #974）。
 * 其他所有子包仍严格限制只能暴露单一入口 "."。
 */
const ALLOWED_EXTRA_EXPORT_SUBPATHS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "packages/contract": {
    "./session-quota-leaf": "./src/quota/session-quota-record.ts",
  },
};

export type ValidatedPackageExports =
  | { readonly ok: true; readonly entries: readonly (readonly [string, string])[] }
  | { readonly ok: false; readonly detail: string };

function getPinnedExportTarget(
  allowedExtra: Readonly<Record<string, string>> | undefined,
  key: string,
): string | undefined {
  return allowedExtra !== undefined && Object.hasOwn(allowedExtra, key)
    ? allowedExtra[key]
    : undefined;
}

function formatAllowedExportsDesc(allowedExtra: Readonly<Record<string, string>> | undefined): string {
  if (allowedExtra === undefined) return '单一入口 "."';
  const entries = Object.entries(allowedExtra).map(([key, target]) => `${key} -> ${target}`);
  return entries.length > 0 ? `"."（以及白名单子路径 ${entries.join("、")}）` : '单一入口 "."';
}

export function validatePackageExportsMap(
  pkgDir: string,
  rawExports: unknown,
): ValidatedPackageExports {
  const recordParsed = ExportsObjectSchema.safeParse(rawExports);
  if (!recordParsed.success) {
    return { ok: false, detail: 'exports 必须是含 "." 入口的对象' };
  }
  const exportsMap = recordParsed.data;
  const keys = Object.keys(exportsMap);
  const allowedExtra = ALLOWED_EXTRA_EXPORT_SUBPATHS[pkgDir];
  const disallowed = keys.filter((key) => key !== "." && getPinnedExportTarget(allowedExtra, key) === undefined);
  if (!keys.includes(".") || disallowed.length > 0) {
    return {
      ok: false,
      detail: `exports 只能暴露 ${formatAllowedExportsDesc(allowedExtra)}，当前键为：${keys.length > 0 ? keys.join("、") : "（空）"}`,
    };
  }
  const entries: (readonly [string, string])[] = [];
  for (const key of keys) {
    const parsedTarget = EntryTargetSchema.safeParse(exportsMap[key]);
    if (!parsedTarget.success) {
      return {
        ok: false,
        detail: `exports["${key}"] 必须是指向包内单一入口文件的相对路径（如 "./src/index.ts"），不能含通配符`,
      };
    }
    const pinnedTarget = getPinnedExportTarget(allowedExtra, key);
    if (pinnedTarget !== undefined && parsedTarget.data !== pinnedTarget) {
      return {
        ok: false,
        detail: `exports["${key}"] 在 ${pkgDir} 的白名单中只能指向 "${pinnedTarget}"，当前为 "${parsedTarget.data}"`,
      };
    }
    entries.push([key, parsedTarget.data]);
  }
  return { ok: true, entries };
}

export function suggestDestinationForRootFile(fileName: string): string {
  if (ALLOWED_ROOT_DIRS.has(fileName)) {
    return `根目录 "${fileName}" 已登记为目录而非文件；请删除该文件并把内容放进 ${fileName}/ 目录内对应位置（见 docs/adr/0012-code-standards-layout-docs.md）。`;
  }
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/u.test(fileName)) {
    return "根目录不放未登记源码或脚本：可运行代码请放到 apps/server、apps/board 或 apps/cli，共用模块请放到 packages/contract、packages/host-runtime、packages/i18n、packages/charters、packages/leak-scan 或 packages/outbound-args，仓库检查脚本请放到 tools/（见 docs/adr/0012-code-standards-layout-docs.md）。";
  }
  if (/\.md$/iu.test(fileName)) {
    return "根目录只放已登记的说明文件（AGENTS.md、CLAUDE.md、GLOSSARY.md、LICENSE、README.md、README.zh-CN.md）；其他文档请移到 docs/（ADR 放 docs/adr/，对外指南放 docs/guide/，调研放 docs/research/）。";
  }
  if (/\.sh$/iu.test(fileName)) {
    return "根目录不放 shell 脚本；仓库自用检查或维护脚本请移到 tools/。";
  }
  return "根目录只允许放置已登记的目录和配置文件；请移到 apps/、packages/、tools/ 或 docs/，确属仓库必需的根配置时请在 tools/layout/check-layout.ts 登记（见 docs/adr/0012-code-standards-layout-docs.md）。";
}

export function suggestDestinationForRootDir(
  dirName: string,
  fileCount: number,
  samplePath: string,
): string {
  const countDesc = `（含 ${String(fileCount)} 个文件，例如 ${samplePath}）`;
  if (ALLOWED_ROOT_FILES.has(dirName)) {
    return `根目录 "${dirName}" 已登记为文件而非目录${countDesc}；请删掉该目录并把内容移回对应位置。`;
  }
  if (dirName === "src") {
    return `根目录不再保留 src/${countDesc}；请把可运行程序移到 apps/server、apps/board 或 apps/cli，共用模块移到 packages/contract、packages/host-runtime、packages/i18n、packages/charters、packages/leak-scan 或 packages/outbound-args（见 docs/adr/0012-code-standards-layout-docs.md）。`;
  }
  if (dirName === "scripts") {
    return `根目录不使用 scripts/${countDesc}；仓库自用的检查和维护脚本请移到 tools/。`;
  }
  return `根目录未登记目录 "${dirName}/"${countDesc}；可运行程序放 apps/，共用包放 packages/，仓库检查放 tools/，文档放 docs/（见 docs/adr/0012-code-standards-layout-docs.md）。`;
}
