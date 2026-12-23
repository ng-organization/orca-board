import { matchesGlob } from "node:path";

/**
 * 两份清单的位置；内容由 baseline-legacy-tests.ts 生成。
 * 放 docs/ 不放 tools/：tools/ 受保护，普通 PR 改不了，删旧测试时就没法同时删掉清单里那一行。
 */
export const NUMBERED_TEST_LIST = "docs/reference/legacy-tests/numbered-test-files.json";
export const SOURCE_TEXT_READ_LIST = "docs/reference/legacy-tests/source-text-read-files.json";

/** 测试、测试夹具和测试辅助文件。目录检查、ESLint 配置、重新生成清单都从这里取。 */
const TEST_AND_AID_GLOBS: readonly string[] = [
  "**/*.test.{ts,tsx}",
  "**/{testing,test-fixtures}/**/*.{ts,tsx}",
  "**/*{fixture,helper}*.{ts,tsx}",
  "**/{test-*,*-test-*}.{ts,tsx}",
];

/** 不准读仓库源码文本的范围：apps/、packages/ 下的测试和夹具（tools/ 下是检查器自己的测试，不归它管）。 */
export const SOURCE_TEXT_READ_GUARDED_GLOBS: readonly string[] = TEST_AND_AID_GLOBS.map(
  (glob) => `{apps,packages}/${glob}`,
);

const NUMBER_OR_ROUND_SEGMENT_RE = /^(?:\d{3,5}|r\d+)$/iu;
const CODE_EXTENSION_RE = /\.tsx?$/u;

function matchesAnyGlob(filePath: string, globs: readonly string[]): boolean {
  return globs.some((glob) => matchesGlob(filePath, glob));
}

/** 文件名按 - . _ 切开后，有一段是 3 至 5 位纯数字（工单号）或 r 加数字（返工轮次）的测试或夹具。 */
export function isNumberedTestFile(filePath: string): boolean {
  const stem = filePath.slice(filePath.lastIndexOf("/") + 1).replace(CODE_EXTENSION_RE, "");
  if (!stem.split(/[-._]/u).some((segment) => NUMBER_OR_ROUND_SEGMENT_RE.test(segment))) return false;
  return matchesAnyGlob(filePath, TEST_AND_AID_GLOBS);
}

export function isSourceTextReadGuarded(filePath: string): boolean {
  return matchesAnyGlob(filePath, SOURCE_TEXT_READ_GUARDED_GLOBS);
}
