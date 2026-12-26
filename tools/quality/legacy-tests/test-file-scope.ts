import { matchesGlob } from "node:path";

export const NUMBERED_TEST_LIST = "docs/reference/legacy-tests/numbered-test-files.json";
export const SOURCE_TEXT_READ_LIST = "docs/reference/legacy-tests/source-text-read-files.json";

const TEST_AND_AID_GLOBS: readonly string[] = [
  "**/*.test.{ts,tsx}",
  "**/{testing,test-fixtures}/**/*.{ts,tsx}",
  "**/*{fixture,helper}*.{ts,tsx}",
  "**/{test-*,*-test-*}.{ts,tsx}",
];

export const SOURCE_TEXT_READ_GUARDED_GLOBS: readonly string[] = TEST_AND_AID_GLOBS.map(
  (glob) => `{apps,packages}/${glob}`,
);

const NUMBER_OR_ROUND_SEGMENT_RE = /^(?:\d{3,5}|r\d+)$/iu;
const CODE_EXTENSION_RE = /\.tsx?$/u;

function matchesAnyGlob(filePath: string, globs: readonly string[]): boolean {
  return globs.some((glob) => matchesGlob(filePath, glob));
}

export function isNumberedTestFile(filePath: string): boolean {
  const stem = filePath.slice(filePath.lastIndexOf("/") + 1).replace(CODE_EXTENSION_RE, "");
  if (!stem.split(/[-._]/u).some((segment) => NUMBER_OR_ROUND_SEGMENT_RE.test(segment))) return false;
  return matchesAnyGlob(filePath, TEST_AND_AID_GLOBS);
}

export function isSourceTextReadGuarded(filePath: string): boolean {
  return matchesAnyGlob(filePath, SOURCE_TEXT_READ_GUARDED_GLOBS);
}
