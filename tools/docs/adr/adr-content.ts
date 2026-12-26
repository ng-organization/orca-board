import {
  classifyMarkdownLines,
  stripAtxClosingHashes,
  type ClassifiedMarkdownLine,
} from "../guides/markdown-lines.ts";

export const REQUIRED_SECTION_TITLE = "考虑过的做法";

export interface AdrViolation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

type HeadingLine = Extract<ClassifiedMarkdownLine, { readonly kind: "heading" }>;

function stripHtmlComments(text: string): string {
  const withoutClosed = text.replace(/<!--[\s\S]*?-->/gu, "");
  return withoutClosed.replace(/<!--[\s\S]*$/gu, "");
}

function isThematicBreak(trimmedLine: string): boolean {
  return (
    /^(?:-\s*){3,}$/u.test(trimmedLine) ||
    /^(?:\*\s*){3,}$/u.test(trimmedLine) ||
    /^(?:_\s*){3,}$/u.test(trimmedLine)
  );
}

function stripOneMarkdownPrefix(current: string): string {
  const afterQuote = current.replace(/^>\s*/u, "").trim();
  if (afterQuote !== current) return afterQuote;
  const afterBullet = current.replace(/^(?:[-*+]|\d+[.)])(?:\s+|$)/u, "").trim();
  if (afterBullet !== current) return afterBullet;
  return current.replace(/^\[[ xX]\](?:\s+|$)/u, "").trim();
}

function isSubstantiveMarkdownLine(rawLine: string): boolean {
  let current = rawLine.trim();
  if (current.length === 0 || isThematicBreak(current)) {
    return false;
  }
  let next = stripOneMarkdownPrefix(current);
  while (next !== current) {
    current = next;
    next = stripOneMarkdownPrefix(current);
  }
  return current.length > 0 && !isThematicBreak(current) && !/^`+$/u.test(current);
}

function hasSubstantiveSectionContent(
  sectionLines: readonly ClassifiedMarkdownLine[],
): boolean {
  if (sectionLines.some((item) => item.kind === "code_content" && item.rawLine.trim().length > 0)) {
    return true;
  }
  const proseLines = sectionLines
    .filter((item): item is Extract<ClassifiedMarkdownLine, { readonly kind: "normal" }> => item.kind === "normal")
    .map((item) => item.rawLine);
  if (proseLines.length === 0) {
    return false;
  }
  const stripped = stripHtmlComments(proseLines.join("\n"));
  return stripped.split(/\r?\n/u).some(isSubstantiveMarkdownLine);
}

function checkAdrFirstLine(
  filePath: string,
  firstLine: string,
  violations: AdrViolation[],
): void {
  if (firstLine.trim().length === 0) {
    violations.push({
      file: filePath,
      line: 1,
      column: 1,
      message: '第 1 行不能为空，必须是 "# 标题" 格式的一级标题',
    });
    return;
  }
  const h1Match = /^# +(.*)$/u.exec(firstLine);
  const rawH1Title = h1Match?.[1];
  if (rawH1Title === undefined) {
    violations.push({
      file: filePath,
      line: 1,
      column: 1,
      message: '第 1 行必须是 "# 标题" 格式的一级标题',
    });
  } else if (stripAtxClosingHashes(rawH1Title).length === 0) {
    violations.push({
      file: filePath,
      line: 1,
      column: 1,
      message: "第 1 行的一级标题内容不能为空",
    });
  }
}

function diagnoseMissingRequiredSection(
  filePath: string,
  bodyItems: readonly ClassifiedMarkdownLine[],
): AdrViolation {
  const wrongLevelHeading = bodyItems.find(
    (item): item is HeadingLine =>
      item.kind === "heading" &&
      item.level !== 2 &&
      item.titleText === REQUIRED_SECTION_TITLE,
  );
  if (wrongLevelHeading !== undefined) {
    return {
      file: filePath,
      line: wrongLevelHeading.lineNum,
      column: 1,
      message: `「${REQUIRED_SECTION_TITLE}」必须是二级标题 "## ${REQUIRED_SECTION_TITLE}"（当前为 ${"#".repeat(wrongLevelHeading.level)} 级标题）`,
    };
  }
  const missingSpaceLine = bodyItems.find(
    (item): item is Extract<ClassifiedMarkdownLine, { readonly kind: "normal" }> =>
      item.kind === "normal" && /^ {0,3}#{1,6}考虑过的做法[ \t#]*$/u.test(item.rawLine),
  );
  if (missingSpaceLine !== undefined) {
    return {
      file: filePath,
      line: missingSpaceLine.lineNum,
      column: 1,
      message: `二级标题 "## ${REQUIRED_SECTION_TITLE}" 的 "##" 后必须有空格`,
    };
  }
  return {
    file: filePath,
    line: 1,
    column: 1,
    message: `缺少 "## ${REQUIRED_SECTION_TITLE}" 一节`,
  };
}

function collectSectionLines(
  classified: readonly ClassifiedMarkdownLine[],
  headingLineNum: number,
): readonly ClassifiedMarkdownLine[] {
  const startPos = classified.findIndex((item) => item.lineNum === headingLineNum);
  if (startPos === -1) return [];
  const sectionLines: ClassifiedMarkdownLine[] = [];
  for (let idx = startPos + 1; idx < classified.length; idx += 1) {
    const item = classified[idx];
    if (item === undefined) continue;
    if (item.kind === "heading" && item.level <= 2) break;
    sectionLines.push(item);
  }
  return sectionLines;
}

function checkTargetHeadings(
  filePath: string,
  classified: readonly ClassifiedMarkdownLine[],
  targetHeadings: readonly HeadingLine[],
  violations: AdrViolation[],
): void {
  const primaryHeading = targetHeadings[0];
  if (primaryHeading === undefined) return;

  for (const heading of targetHeadings) {
    if (!/^## +/u.test(heading.rawLine)) {
      violations.push({
        file: filePath,
        line: heading.lineNum,
        column: 1,
        message: `二级标题必须顶格写成 "## ${REQUIRED_SECTION_TITLE}"`,
      });
    }
    const sectionLines = collectSectionLines(classified, heading.lineNum);
    if (!hasSubstantiveSectionContent(sectionLines)) {
      violations.push({
        file: filePath,
        line: heading.lineNum,
        column: 1,
        message: `"## ${REQUIRED_SECTION_TITLE}" 一节内容不能为空`,
      });
    }
  }

  for (let idx = 1; idx < targetHeadings.length; idx += 1) {
    const duplicate = targetHeadings[idx];
    if (duplicate !== undefined) {
      violations.push({
        file: filePath,
        line: duplicate.lineNum,
        column: 1,
        message: `"## ${REQUIRED_SECTION_TITLE}" 一节重复出现（首次出现在第 ${String(primaryHeading.lineNum)} 行）`,
      });
    }
  }
}

export function validateAdrContent(
  filePath: string,
  content: string,
): readonly AdrViolation[] {
  const violations: AdrViolation[] = [];
  if (content.startsWith("\uFEFF")) {
    violations.push({
      file: filePath,
      line: 1,
      column: 1,
      message: '文件开头包含 UTF-8 BOM，第 1 行必须直接以 "# 标题" 开头',
    });
  }

  const normalizedContent = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = normalizedContent.split(/\r?\n/u);
  checkAdrFirstLine(filePath, lines[0] ?? "", violations);

  const classified = classifyMarkdownLines(lines);
  const bodyItems = classified.filter(
    (item) => !(item.lineNum === 1 && item.kind === "heading" && item.level === 1),
  );
  const targetHeadings = bodyItems.filter(
    (item): item is HeadingLine =>
      item.kind === "heading" &&
      item.level === 2 &&
      item.titleText === REQUIRED_SECTION_TITLE,
  );

  if (targetHeadings.length === 0) {
    violations.push(diagnoseMissingRequiredSection(filePath, bodyItems));
    return violations;
  }

  checkTargetHeadings(filePath, classified, targetHeadings, violations);
  return violations;
}
