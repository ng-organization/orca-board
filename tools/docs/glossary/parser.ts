import { isFenceClose, matchFenceOpen, type FenceState } from "../guides/markdown-lines.ts";
import {
  DEFAULT_GLOSSARY_PATH,
  RESEARCH_DIR_PREFIX,
  isPureAsciiTerm,
  isSameTerm,
  type AvoidTermEntry,
  type FormalTermEntry,
  type GlossaryViolation,
  type ParsedGlossary,
  type ScanTargetKind,
} from "./types.ts";

function classifyGithubTemplateTarget(filePath: string): ScanTargetKind | null {
  if (filePath.startsWith(".github/ISSUE_TEMPLATE/")) {
    if (filePath.endsWith(".md")) return "markdown";
    if (filePath.endsWith(".yml") || filePath.endsWith(".yaml")) return "yaml_template";
    return null;
  }
  if (
    filePath === ".github/pull_request_template.md" ||
    filePath === ".github/PULL_REQUEST_TEMPLATE.md" ||
    (filePath.startsWith(".github/PULL_REQUEST_TEMPLATE/") && filePath.endsWith(".md"))
  ) {
    return "markdown";
  }
  return null;
}

function classifyProductSourceTarget(filePath: string): ScanTargetKind | null {
  if (filePath.split("/").includes("__tests__")) {
    return null;
  }
  if (
    filePath === "index.html" ||
    /^(?:src|web|apps|packages|public)\/(?:.+\/)?[^/]+\.html$/u.test(filePath)
  ) {
    return /\.test\.html$/u.test(filePath) ? null : "html";
  }
  if (/^(?:src|web|apps|packages)\/(?:.+\/)?[^/]+\.(?:ts|tsx|js|jsx)$/u.test(filePath)) {
    if (filePath.endsWith(".d.ts") || /\.test\.(?:ts|tsx|js|jsx)$/u.test(filePath)) {
      return null;
    }
    return "code";
  }
  return null;
}

function classifyCharterTarget(filePath: string): ScanTargetKind | null {
  if (!filePath.startsWith("packages/charters/")) return null;
  if (/\.test\.[^/]+$/u.test(filePath)) return null;
  if (filePath.endsWith(".md") || filePath.endsWith(".txt")) return "markdown";
  if (filePath.endsWith(".yml") || filePath.endsWith(".yaml")) return "yaml_template";
  return null;
}

export function classifyScanTarget(
  filePath: string,
  glossaryPath = DEFAULT_GLOSSARY_PATH,
): ScanTargetKind | null {
  if (filePath === glossaryPath) return "glossary";
  if (/^[^/]+\.md$/u.test(filePath)) return "markdown";
  if (filePath.startsWith("docs/") && filePath.endsWith(".md")) {
    return filePath.startsWith(RESEARCH_DIR_PREFIX) ? null : "markdown";
  }
  const charterKind = classifyCharterTarget(filePath);
  if (charterKind !== null) return charterKind;
  const templateKind = classifyGithubTemplateTarget(filePath);
  if (templateKind !== null) return templateKind;
  return classifyProductSourceTarget(filePath);
}

interface ParseState {
  currentTerm: { readonly term: string; readonly line: number; hasAvoidLine: boolean } | null;
  readonly formalTerms: FormalTermEntry[];
  readonly formalFirstLine: Map<string, number>;
  readonly avoidTerms: AvoidTermEntry[];
  readonly avoidDefinitionLines: Set<number>;
  readonly violations: GlossaryViolation[];
}

function handleFormalTermLine(
  glossaryPath: string,
  lineNum: number,
  rawName: string,
  state: ParseState,
): void {
  const term = rawName.trim();
  if (term.length === 0) {
    state.violations.push({
      file: glossaryPath,
      line: lineNum,
      column: 1,
      message: "词汇表正式词条名称不能为空",
    });
    state.currentTerm = null;
    return;
  }
  const prevLine = state.formalFirstLine.get(term);
  if (prevLine !== undefined) {
    state.violations.push({
      file: glossaryPath,
      line: lineNum,
      column: 1,
      message: `词汇表正式词条「${term}」重复定义（首次出现在第 ${String(prevLine)} 行）`,
    });
  } else {
    state.formalFirstLine.set(term, lineNum);
    state.formalTerms.push({ term, line: lineNum });
  }
  state.currentTerm = { term, line: lineNum, hasAvoidLine: false };
}

function handleAvoidTermLine(
  glossaryPath: string,
  lineNum: number,
  rawPayload: string,
  state: ParseState,
): void {
  state.avoidDefinitionLines.add(lineNum);
  if (state.currentTerm === null) {
    state.violations.push({
      file: glossaryPath,
      line: lineNum,
      column: 1,
      message: '`_别说_：` 行缺少所属的 "**正式词**：" 词条',
    });
    return;
  }
  if (state.currentTerm.hasAvoidLine) {
    state.violations.push({
      file: glossaryPath,
      line: lineNum,
      column: 1,
      message: `词条「${state.currentTerm.term}」重复写了多行 \`_别说_：\`，请合并到同一行`,
    });
    return;
  }
  state.currentTerm.hasAvoidLine = true;
  const rawList = rawPayload.trim();
  if (rawList.length === 0) {
    state.violations.push({
      file: glossaryPath,
      line: lineNum,
      column: 1,
      message: `词条「${state.currentTerm.term}」的 \`_别说_：\` 列表不能为空`,
    });
    return;
  }
  for (const rawItem of rawList.split(/[、，,]/u)) {
    const cleaned = rawItem.trim();
    if (cleaned.length === 0) {
      state.violations.push({
        file: glossaryPath,
        line: lineNum,
        column: 1,
        message: `词条「${state.currentTerm.term}」的 \`_别说_：\` 列表包含空词项`,
      });
      continue;
    }
    state.avoidTerms.push({
      avoid: cleaned,
      replacement: state.currentTerm.term,
      line: lineNum,
    });
  }
}

function checkGlossaryConsistency(glossaryPath: string, state: ParseState): void {
  if (state.formalTerms.length === 0) {
    state.violations.push({
      file: glossaryPath,
      line: 1,
      column: 1,
      message: '词汇表未定义任何 "**正式词**：" 词条',
    });
  } else if (state.avoidTerms.length === 0 && state.violations.length === 0) {
    state.violations.push({
      file: glossaryPath,
      line: 1,
      column: 1,
      message: '词汇表未读出任何 "_别说_：" 词项',
    });
  }

  const seenAvoid = new Map<string, AvoidTermEntry>();
  for (const entry of state.avoidTerms) {
    const conflictingFormal = state.formalTerms.find((f) => isSameTerm(f.term, entry.avoid));
    if (conflictingFormal !== undefined) {
      state.violations.push({
        file: glossaryPath,
        line: entry.line,
        column: 1,
        message: `「别说」词「${entry.avoid}」本身已是正式词（第 ${String(conflictingFormal.line)} 行），请移除冲突`,
      });
      continue;
    }
    const dedupKey = isPureAsciiTerm(entry.avoid)
      ? `ascii:${entry.avoid.toLowerCase()}`
      : `raw:${entry.avoid}`;
    const prev = seenAvoid.get(dedupKey);
    if (prev !== undefined) {
      state.violations.push({
        file: glossaryPath,
        line: entry.line,
        column: 1,
        message: `「别说」词「${entry.avoid}」重复出现（已在第 ${String(prev.line)} 行归入「${prev.replacement}」）`,
      });
      continue;
    }
    seenAvoid.set(dedupKey, entry);
  }
}

function processGlossaryLine(glossaryPath: string, lineNum: number, line: string, state: ParseState): void {
  if (/^ {0,3}#{1,6}(?:[ \t]+.*|[ \t]*)$/u.test(line)) {
    state.currentTerm = null;
    return;
  }
  const termMatch = /^\*\*([^*\r\n]*)\*\*[：:][ \t]*(.*)$/u.exec(line);
  if (termMatch !== null) {
    handleFormalTermLine(glossaryPath, lineNum, termMatch[1] ?? "", state);
    return;
  }
  const avoidMatch = /^_别说_[：:][ \t]*(.*)$/u.exec(line);
  if (avoidMatch !== null) {
    handleAvoidTermLine(glossaryPath, lineNum, avoidMatch[1] ?? "", state);
    return;
  }
  if (
    /^[ \t]*(?:_别说_|\*别说\*|\*\*别说\*\*|别说)[ \t]*[：:]/u.test(line) ||
    /^[ \t]*_别说_(?![：:])/u.test(line)
  ) {
    state.avoidDefinitionLines.add(lineNum);
    state.violations.push({
      file: glossaryPath,
      line: lineNum,
      column: 1,
      message: '「别说」行格式错误，必须顶格写成 "_别说_：词1、词2"',
    });
  }
}

export function parseGlossary(glossaryPath: string, rawContent: string): ParsedGlossary {
  const content = rawContent.startsWith("\uFEFF") ? rawContent.slice(1) : rawContent;
  const lines = content.split(/\r?\n/u);
  const state: ParseState = {
    currentTerm: null,
    formalTerms: [],
    formalFirstLine: new Map(),
    avoidTerms: [],
    avoidDefinitionLines: new Set(),
    violations: [],
  };

  let activeFence: FenceState | null = null;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line === undefined) continue;
    if (activeFence !== null) {
      if (isFenceClose(line, activeFence)) activeFence = null;
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened !== null) {
      activeFence = opened;
      continue;
    }
    processGlossaryLine(glossaryPath, idx + 1, line, state);
  }

  checkGlossaryConsistency(glossaryPath, state);
  return {
    formalTerms: state.formalTerms,
    avoidTerms: state.avoidTerms,
    avoidDefinitionLines: state.avoidDefinitionLines,
    violations: state.violations,
  };
}
