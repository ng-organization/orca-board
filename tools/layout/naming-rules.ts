export interface LayoutRuleViolation {
  readonly path: string;
  readonly message: string;
}

interface ParsedTestFileName {
  readonly isTest: true;
  readonly beforeTestTail: string;
  readonly subject: string;
  readonly scenarioParts: readonly string[];
  readonly testTail: string;
  readonly ext: ".ts" | ".tsx";
}

export type ParsedFileKind =
  | ParsedTestFileName
  | {
      readonly isTest: false;
      readonly stem: string;
      readonly ext: string;
    };

export interface FileNameCheckOutcome {
  readonly violations: readonly LayoutRuleViolation[];
  readonly hasForbiddenTestSuffix: boolean;
}

const TEST_TAIL_RE =
  /^(.+?)((?:\.acceptance)?(?:\.(?:integration|e2e))?\.test\.(tsx?))$/u;
const KEBAB_SEGMENT_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const PASCAL_SEGMENT_RE = /^[A-Z][A-Za-z0-9]*$/u;
const BATCH_TOKEN_RE =
  /(?:^|[-_.])(?:(?:segment|seg|phase|review|audit)\d+|rereview\d*)(?=$|[-_.])/iu;
const PASCAL_BATCH_TOKEN_RE =
  /(?:Segment|Seg|Phase|Review|Audit)\d+|Rereview\d*/u;
const FORBIDDEN_TEST_SUFFIX_RE =
  /-(?:review|audit|regressions|repro|fixes)$/iu;
const FORBIDDEN_TEST_SCENARIO_RE =
  /^(?:review|audit|regressions|repro|fixes)$/iu;
const VAGUE_WORD_SEGMENT_RE =
  /(?:^|[-.])(?:utils|helpers|misc)(?=$|[-.])/iu;

export function parseFileKind(fileName: string): ParsedFileKind {
  const testMatch = TEST_TAIL_RE.exec(fileName);
  if (testMatch !== null) {
    const beforeTestTail = testMatch[1] ?? "";
    const testTail = testMatch[2] ?? "";
    const rawExt = testMatch[3] === "tsx" ? ".tsx" : ".ts";
    const parts = beforeTestTail.split(".");
    const subject = parts[0] ?? "";
    return {
      isTest: true,
      beforeTestTail,
      subject,
      scenarioParts: parts.slice(1),
      testTail,
      ext: rawExt,
    };
  }
  const dotIdx = fileName.indexOf(".");
  if (dotIdx <= 0) {
    return { isTest: false, stem: fileName, ext: "" };
  }
  return {
    isTest: false,
    stem: fileName.slice(0, dotIdx),
    ext: fileName.slice(dotIdx),
  };
}

export function isTestFilePath(filePath: string): boolean {
  const fileName = filePath.slice(filePath.lastIndexOf("/") + 1);
  return TEST_TAIL_RE.test(fileName);
}

function toKebabCase(raw: string): string {
  const normalized = raw
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1-$2")
    .replace(/[_\s]+/gu, "-")
    .toLowerCase()
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return normalized.length > 0 ? normalized : "<具体职责名>";
}

function stripBatchTokens(stem: string): string {
  const cleaned = stem
    .replace(/(?:^|[-_.])(?:(?:segment|seg|phase|review|audit)\d+|rereview\d*)(?=$|[-_.])/giu, "-")
    .replace(/(?:Segment|Seg|Phase|Review|Audit)\d+|Rereview\d*/gu, "")
    .replace(/-{2,}/gu, "-")
    .replace(/\.{2,}/gu, ".")
    .replace(/^[-_.]+|[-_.]+$/gu, "");
  return cleaned.length > 0 ? cleaned : "<具体功能或对象名>";
}

function stripVagueWords(stem: string): string {
  const cleaned = stem
    .replace(/(?:^|[-])(?:utils|helpers|misc)(?=$|[-.])/giu, "")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return cleaned.length > 0 ? cleaned : "<具体职责>";
}

function checkBatchTokenViolation(
  filePath: string,
  stemPart: string,
  tailPart: string,
): LayoutRuleViolation | null {
  if (!BATCH_TOKEN_RE.test(stemPart) && !PASCAL_BATCH_TOKEN_RE.test(stemPart)) {
    return null;
  }
  const suggested = `${stripBatchTokens(stemPart)}${tailPart}`;
  return {
    path: filePath,
    message: `禁止用开发批次或打回轮次给文件起名（如 segmentN、segN、phaseN、reviewN、auditN、rereview）；请改名为 "${suggested}"（按模块实际职责命名，见 docs/adr/0012-code-standards-layout-docs.md）。`,
  };
}

function checkVagueWordViolation(
  filePath: string,
  stemPart: string,
  tailPart: string,
): LayoutRuleViolation | null {
  if (!VAGUE_WORD_SEGMENT_RE.test(stemPart)) {
    return null;
  }
  const stripped = stripVagueWords(stemPart);
  const suggested = `${stripped}${tailPart}`;
  return {
    path: filePath,
    message: `禁止使用说不清职责的词（utils / helpers / misc 及 -utils / -helpers 结尾）；请按实际职责改名，例如 "${suggested}"（见 docs/adr/0012-code-standards-layout-docs.md）。`,
  };
}

function checkTestRoundSuffixViolation(
  filePath: string,
  parsed: ParsedTestFileName,
): LayoutRuleViolation | null {
  if (FORBIDDEN_TEST_SUFFIX_RE.test(parsed.beforeTestTail)) {
    const stripped = parsed.beforeTestTail.replace(FORBIDDEN_TEST_SUFFIX_RE, "");
    const base = stripped.length > 0 ? stripped : "<被测模块名>";
    const suggested = `${base}${parsed.testTail}`;
    return {
      path: filePath,
      message: `测试文件名禁止在测试后缀前以 -review / -audit / -regressions / -repro / -fixes 结尾；请直接按被测模块或具体场景命名，改为 "${suggested}"（见 docs/adr/0012-code-standards-layout-docs.md）。`,
    };
  }
  const badScenario = parsed.scenarioParts.find((part) => FORBIDDEN_TEST_SCENARIO_RE.test(part));
  if (badScenario !== undefined) {
    const kept = parsed.scenarioParts.filter((part) => !FORBIDDEN_TEST_SCENARIO_RE.test(part));
    const base = kept.length > 0 ? `${parsed.subject}.${kept.join(".")}` : parsed.subject;
    const suggested = `${base}${parsed.testTail}`;
    return {
      path: filePath,
      message: `测试文件名禁止用打回轮次或回归词 ".${badScenario}" 当场景段；请改为 "${suggested}" 或写明具体业务场景（见 docs/adr/0012-code-standards-layout-docs.md）。`,
    };
  }
  return null;
}

function checkCaseViolation(
  filePath: string,
  block: string,
  parsed: ParsedFileKind,
): LayoutRuleViolation | null {
  const allowBoardComponent = block === "apps/board" && parsed.ext === ".tsx";
  if (parsed.isTest) {
    const subjectOk =
      KEBAB_SEGMENT_RE.test(parsed.subject) ||
      (allowBoardComponent && PASCAL_SEGMENT_RE.test(parsed.subject));
    const scenariosOk = parsed.scenarioParts.every((part) => KEBAB_SEGMENT_RE.test(part));
    if (subjectOk && scenariosOk) return null;
    const fixedSubject = subjectOk ? parsed.subject : toKebabCase(parsed.subject);
    const fixedScenarios = parsed.scenarioParts.map((part) =>
      KEBAB_SEGMENT_RE.test(part) ? part : toKebabCase(part),
    );
    const suggested = `${[fixedSubject, ...fixedScenarios].join(".")}${parsed.testTail}`;
    return {
      path: filePath,
      message: `文件名须为小写加连字符（看板 .tsx 组件测试主体允许大写开头，场景段仍须小写加连字符）；请改名为 "${suggested}"（见 docs/adr/0012-code-standards-layout-docs.md）。`,
    };
  }
  const stemOk =
    KEBAB_SEGMENT_RE.test(parsed.stem) ||
    (allowBoardComponent && PASCAL_SEGMENT_RE.test(parsed.stem));
  if (stemOk) return null;
  const suggested = `${toKebabCase(parsed.stem)}${parsed.ext}`;
  return {
    path: filePath,
    message: `文件名须为小写加连字符（仅看板 .tsx 组件文件允许大写开头）；请改名为 "${suggested}"（见 docs/adr/0012-code-standards-layout-docs.md）。`,
  };
}

export function checkFileName(
  filePath: string,
  block: string,
): FileNameCheckOutcome {
  const fileName = filePath.slice(filePath.lastIndexOf("/") + 1);
  const parsed = parseFileKind(fileName);
  const violations: LayoutRuleViolation[] = [];
  let hasForbiddenTestSuffix = false;

  const stemPart = parsed.isTest ? parsed.beforeTestTail : parsed.stem;
  const tailPart = parsed.isTest ? parsed.testTail : parsed.ext;

  const caseIssue = checkCaseViolation(filePath, block, parsed);
  if (caseIssue !== null) violations.push(caseIssue);

  const batchIssue = checkBatchTokenViolation(filePath, stemPart, tailPart);
  if (batchIssue !== null) violations.push(batchIssue);

  if (parsed.isTest) {
    const testSuffixIssue = checkTestRoundSuffixViolation(filePath, parsed);
    if (testSuffixIssue !== null) {
      hasForbiddenTestSuffix = true;
      violations.push(testSuffixIssue);
    }
  }

  const vagueIssue = checkVagueWordViolation(filePath, stemPart, tailPart);
  if (vagueIssue !== null) violations.push(vagueIssue);

  return { violations, hasForbiddenTestSuffix };
}

export function checkSubDirName(
  dirPath: string,
  dirName: string,
): LayoutRuleViolation | null {
  if (BATCH_TOKEN_RE.test(dirName) || PASCAL_BATCH_TOKEN_RE.test(dirName)) {
    return {
      path: dirPath,
      message: `目录名 "${dirName}" 禁止包含开发批次或打回轮次；请改为按业务职责命名的 "${stripBatchTokens(dirName)}"（见 docs/adr/0012-code-standards-layout-docs.md）。`,
    };
  }
  if (VAGUE_WORD_SEGMENT_RE.test(dirName)) {
    return {
      path: dirPath,
      message: `目录名 "${dirName}" 禁止使用说不清职责的词（utils / helpers / misc）；请改为具体职责目录名（见 docs/adr/0012-code-standards-layout-docs.md）。`,
    };
  }
  if (!KEBAB_SEGMENT_RE.test(dirName)) {
    return {
      path: dirPath,
      message: `目录名 "${dirName}" 须为小写加连字符；请改名为 "${toKebabCase(dirName)}"（见 docs/adr/0012-code-standards-layout-docs.md）。`,
    };
  }
  return null;
}
