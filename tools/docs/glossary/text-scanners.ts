import { classifyMarkdownLines } from "../guides/markdown-lines.ts";
import { scanSingleLineSegment } from "./segment-scanner.ts";
import {
  getGlossaryMatcher,
  stripHtmlCommentsPreservingLayout,
  type GlossaryViolation,
  type ParsedGlossary,
} from "./types.ts";

export function scanMarkdownContent(
  file: string,
  rawContent: string,
  glossary: ParsedGlossary,
  skipLines: ReadonlySet<number> = new Set<number>(),
): readonly GlossaryViolation[] {
  const matcher = getGlossaryMatcher(glossary);
  if (matcher.canPrefilterRawText && !matcher.mayContainAvoid(rawContent, false)) {
    return [];
  }
  const withoutBom = rawContent.startsWith("\uFEFF") ? ` ${rawContent.slice(1)}` : rawContent;
  const classified = classifyMarkdownLines(
    stripHtmlCommentsPreservingLayout(withoutBom).split(/\r?\n/u),
  );
  const violations: GlossaryViolation[] = [];

  for (const item of classified) {
    if (item.kind === "fence_delimiter" || skipLines.has(item.lineNum)) continue;
    const inCodeBlock = item.kind === "code_content";
    violations.push(
      ...scanSingleLineSegment({
        file,
        lineNumber: item.lineNum,
        columnOffset: 0,
        text: item.rawLine,
        glossary,
        allowStrikethroughMention: !inCodeBlock,
        skipPureAsciiAvoid: inCodeBlock,
      }),
    );
  }
  return violations;
}

export function scanYamlTemplateContent(
  file: string,
  rawContent: string,
  glossary: ParsedGlossary,
): readonly GlossaryViolation[] {
  const matcher = getGlossaryMatcher(glossary);
  if (matcher.canPrefilterRawText && !matcher.mayContainAvoid(rawContent, false)) {
    return [];
  }
  const lines = rawContent.split(/\r?\n/u);
  const violations: GlossaryViolation[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx];
    if (rawLine === undefined || /^\s*#/u.test(rawLine)) continue;
    const withoutComment = rawLine.replace(/(?<=\s)#.*$/u, "");
    const maskedKey = withoutComment.replace(
      /^(\s*(?:-\s+)?[A-Za-z0-9_-]+\s*:)(?=\s|$)/u,
      (m) => " ".repeat(m.length),
    );
    violations.push(
      ...scanSingleLineSegment({
        file,
        lineNumber: idx + 1,
        columnOffset: 0,
        text: maskedKey,
        glossary,
        allowStrikethroughMention: false,
        skipPureAsciiAvoid: false,
      }),
    );
  }
  return violations;
}
