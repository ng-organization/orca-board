import { compareCodeUnitOrder, formatUnknownError } from "../check-shared.ts";
import { REGENERATE_HINT, parseLegacyList } from "./legacy-list-file.ts";
import {
  NUMBERED_TEST_LIST,
  SOURCE_TEXT_READ_LIST,
  isNumberedTestFile,
  isSourceTextReadGuarded,
} from "./test-file-scope.ts";

type ReadFileText = (filePath: string) => Promise<string | null>;

export interface LegacyListViolation {
  readonly path: string;
  readonly message: string;
}

interface LegacyList {
  readonly path: string;
  readonly isOffender: (filePath: string, readFileText: ReadFileText) => Promise<boolean>;
  readonly fix: string;
}

const ADR_HINT = "见 docs/adr/0012-code-standards-layout-docs.md";
const NUMBERED_FIX =
  "请按测的功能改名（如 <模块>.<场景>.test.ts、<模块>-test-fixture.ts），能并进同模块已有测试文件的直接并进去";
const SOURCE_READ_FIX = "请改测外部行为：导入被测模块调用它，断言返回值、输出或界面，不读 .ts / .tsx 源码文本";
const SOURCE_READ_RULE = "orca/no-source-text-read-in-test";

type SourceTextReadJudge = (filePath: string, text: string) => boolean;

async function loadSourceTextReadJudge(): Promise<SourceTextReadJudge> {
  const [{ TSESLint }, { default: tseslint }, { noSourceTextReadInTestRule }] = await Promise.all([
    import("@typescript-eslint/utils"),
    import("typescript-eslint"),
    import("../../eslint-rules/test-rules/no-source-text-read-in-test.ts"),
  ]);
  const linter = new TSESLint.Linter({ configType: "flat" });
  return (filePath, text) => {
    const messages = linter.verify(
      text,
      {
        files: ["**/*.{ts,tsx}"],
        languageOptions: { parser: tseslint.parser },
        linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "off" },
        plugins: { orca: { rules: { "no-source-text-read-in-test": noSourceTextReadInTestRule } } },
        rules: { [SOURCE_READ_RULE]: "error" },
      },
      { filename: filePath },
    );
    const broken = messages.find((message) => message.ruleId !== SOURCE_READ_RULE);
    if (broken !== undefined) {
      throw new Error(`${filePath}:${String(broken.line)} 解析不了，判断不出有没有读源码：${broken.message}`);
    }
    return messages.length > 0;
  };
}

let sourceTextReadJudge: Promise<SourceTextReadJudge> | undefined;

async function readsRepoSourceText(filePath: string, text: string): Promise<boolean> {
  if (!text.includes("readFile")) return false;
  sourceTextReadJudge ??= loadSourceTextReadJudge();
  return (await sourceTextReadJudge)(filePath, text);
}

const LEGACY_LISTS: readonly LegacyList[] = [
  {
    path: NUMBERED_TEST_LIST,
    isOffender: (filePath) => Promise.resolve(isNumberedTestFile(filePath)),
    fix: NUMBERED_FIX,
  },
  {
    path: SOURCE_TEXT_READ_LIST,
    isOffender: async (filePath, readFileText) => {
      if (!isSourceTextReadGuarded(filePath)) return false;
      const text = await readFileText(filePath);
      return text !== null && (await readsRepoSourceText(filePath, text));
    },
    fix: SOURCE_READ_FIX,
  },
];

async function collectOffenders(
  list: LegacyList, files: readonly string[], readFileText: ReadFileText,
): Promise<readonly string[]> {
  const checked = await Promise.all(
    files.map(async (filePath) => ({ filePath, isOffender: await list.isOffender(filePath, readFileText) })),
  );
  return checked.filter((entry) => entry.isOffender).map((entry) => entry.filePath);
}

export async function buildLegacyListTexts(
  trackedFiles: readonly string[], readFileText: ReadFileText,
): Promise<ReadonlyMap<string, string>> {
  const sorted = [...trackedFiles].sort(compareCodeUnitOrder);
  const texts = new Map<string, string>();
  for (const list of LEGACY_LISTS) {
    const offenders = await collectOffenders(list, sorted, readFileText);
    texts.set(list.path, `${JSON.stringify(offenders, null, 2)}\n`);
  }
  return texts;
}

function findAddedEntries(list: LegacyList, listed: readonly string[], base: readonly string[]): LegacyListViolation[] {
  const baseSet = new Set(base);
  return listed.filter((filePath) => !baseSet.has(filePath)).map((filePath) => ({
    path: filePath,
    message: `${list.path} 只准变短，不能把这个文件加进去（主干分叉点上的清单里没有它）；${list.fix}，再把这一行删掉（${ADR_HINT}）。`,
  }));
}

function missingListViolation(list: LegacyList): LegacyListViolation {
  return {
    path: list.path,
    message: `主干分叉点上有这份清单，现在却读不到：它被删了，或换成了符号链接之类的非普通文本文件。请用 git checkout "$(git merge-base HEAD origin/main)" -- ${list.path} 恢复成普通文件，再删掉过时的行；一行都不剩时也要留着文件，内容写 []（${ADR_HINT}）。`,
  };
}

async function checkOneList(
  list: LegacyList,
  sortedFiles: readonly string[],
  readFileText: ReadFileText,
  readBaselineFileText: ReadFileText | undefined,
): Promise<LegacyListViolation[]> {
  const text = await readFileText(list.path);
  const listed = text === null ? [] : parseLegacyList(list.path, text);
  const tracked = new Set(sortedFiles);
  const offenders = new Set(await collectOffenders(list, listed.filter((filePath) => tracked.has(filePath)), readFileText));
  const violations = listed.filter((filePath) => !offenders.has(filePath)).map((filePath) => ({
    path: filePath,
    message: `这个文件${tracked.has(filePath) ? "已经不违规" : "已经不在仓库里"}，却还列在 ${list.path} 里；请在同一个 PR 里把这一行删掉（${REGENERATE_HINT}）。`,
  }));
  if (readBaselineFileText === undefined) return violations;
  try {
    const baseText = await readBaselineFileText(list.path);
    if (baseText === null) return violations;
    if (text === null) violations.push(missingListViolation(list));
    else violations.push(...findAddedEntries(list, listed, parseLegacyList(list.path, baseText)));
  } catch (err: unknown) {
    violations.push({
      path: list.path,
      message: `取不到主干分叉点（git merge-base HEAD origin/main）上的这份清单，没法核对它有没有变长：${formatUnknownError(err)}；请先跑 git fetch origin main（浅克隆要取全历史）再重查。`,
    });
  }
  return violations;
}

export async function checkLegacyTestLists(
  sortedFiles: readonly string[],
  readFileText: ReadFileText,
  readBaselineFileText?: ReadFileText,
): Promise<LegacyListViolation[]> {
  const numberedText = await readFileText(NUMBERED_TEST_LIST);
  const listed = new Set(numberedText === null ? [] : parseLegacyList(NUMBERED_TEST_LIST, numberedText));
  const violations: LegacyListViolation[] = sortedFiles
    .filter((filePath) => isNumberedTestFile(filePath) && !listed.has(filePath))
    .map((filePath) => ({
      path: filePath,
      message: `测试和测试夹具的文件名不准带工单号或返工轮次（3 至 5 位数字，或 r 加数字；年份、端口、尺寸、状态码也算，请改用文字）；${NUMBERED_FIX}（${ADR_HINT}）。`,
    }));
  const perList = await Promise.all(
    LEGACY_LISTS.map((list) => checkOneList(list, sortedFiles, readFileText, readBaselineFileText)),
  );
  return [...violations, ...perList.flat()];
}
