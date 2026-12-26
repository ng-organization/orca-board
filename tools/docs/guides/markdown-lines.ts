import { findBacktickCodeSpans } from "../../quality/check-shared.ts";

export interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

export type ClassifiedMarkdownLine =
  | {
      readonly kind: "heading";
      readonly lineNum: number;
      readonly indent: number;
      readonly level: number;
      readonly titleText: string;
      readonly rawLine: string;
    }
  | {
      readonly kind: "fence_delimiter";
      readonly lineNum: number;
    }
  | {
      readonly kind: "code_content";
      readonly lineNum: number;
      readonly rawLine: string;
    }
  | {
      readonly kind: "normal";
      readonly lineNum: number;
      readonly rawLine: string;
    };

export function stripAtxClosingHashes(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (trimmed.length === 0 || /^#+$/u.test(trimmed)) {
    return "";
  }
  return trimmed.replace(/[ \t]+#+$/u, "").trim();
}

export function matchFenceOpen(line: string): FenceState | null {
  const backtickMatch = /^ {0,3}(`{3,})([^`]*)$/u.exec(line);
  const backtickMarks = backtickMatch?.[1];
  if (backtickMarks !== undefined) {
    return { char: "`", length: backtickMarks.length };
  }
  const tildeMatch = /^ {0,3}(~{3,})(.*)$/u.exec(line);
  const tildeMarks = tildeMatch?.[1];
  if (tildeMarks !== undefined) {
    return { char: "~", length: tildeMarks.length };
  }
  return null;
}

export function isFenceClose(line: string, activeFence: FenceState): boolean {
  const closeMatch =
    activeFence.char === "`"
      ? /^ {0,3}(`{3,})[ \t]*$/u.exec(line)
      : /^ {0,3}(~{3,})[ \t]*$/u.exec(line);
  const marks = closeMatch?.[1];
  return marks !== undefined && marks.length >= activeFence.length;
}

export function classifyMarkdownLines(
  lines: readonly string[],
): readonly ClassifiedMarkdownLine[] {
  const result: ClassifiedMarkdownLine[] = [];
  let activeFence: FenceState | null = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line === undefined) continue;
    const lineNum = idx + 1;

    if (activeFence !== null) {
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
        result.push({ kind: "fence_delimiter", lineNum });
      } else {
        result.push({ kind: "code_content", lineNum, rawLine: line });
      }
      continue;
    }

    const opened = matchFenceOpen(line);
    if (opened !== null) {
      activeFence = opened;
      result.push({ kind: "fence_delimiter", lineNum });
      continue;
    }

    const headingMatch = /^( {0,3})(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/u.exec(line);
    const indentPart = headingMatch?.[1];
    const hashesPart = headingMatch?.[2];
    if (indentPart !== undefined && hashesPart !== undefined) {
      result.push({
        kind: "heading",
        lineNum,
        indent: indentPart.length,
        level: hashesPart.length,
        titleText: stripAtxClosingHashes(headingMatch?.[3] ?? ""),
        rawLine: line,
      });
      continue;
    }

    result.push({ kind: "normal", lineNum, rawLine: line });
  }
  return result;
}

export function splitMarkdownLines(content: string): readonly string[] {
  const clean = content.startsWith("\uFEFF") ? content.slice(1) : content;
  if (clean.length === 0) return [];
  const lines = clean.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function maskInlineCodeSpans(line: string): string {
  const spans = findBacktickCodeSpans(line);
  if (spans.length === 0) return line;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += line.slice(cursor, span.start) + " ".repeat(span.end - span.start);
    cursor = span.end;
  }
  return out + line.slice(cursor);
}
