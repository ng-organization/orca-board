import { z } from "zod";
import { RepoRelativePathSchema } from "../../quality/check-shared.ts";

export { RepoRelativePathSchema };

export const DEFAULT_GLOSSARY_PATH = "GLOSSARY.md";
export const RESEARCH_DIR_PREFIX = "docs/research/";

export const RepoFileListSchema = z.array(RepoRelativePathSchema);
export const ScannedFileContentSchema = z.string();

export type ScanTargetKind =
  | "glossary"
  | "markdown"
  | "yaml_template"
  | "html"
  | "code";

export interface FormalTermEntry {
  readonly term: string;
  readonly line: number;
}

export interface AvoidTermEntry {
  readonly avoid: string;
  readonly replacement: string;
  readonly line: number;
}

export interface GlossaryViolation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface ParsedGlossary {
  readonly formalTerms: readonly FormalTermEntry[];
  readonly avoidTerms: readonly AvoidTermEntry[];
  readonly avoidDefinitionLines: ReadonlySet<number>;
  readonly violations: readonly GlossaryViolation[];
}

export interface GlossaryCheckSource {
  readonly glossaryPath?: string;
  readonly listRepoFiles: () => Promise<readonly string[]>;
  readonly readFileText: (filePath: string) => Promise<string | null>;
  readonly readBaseFileText?: (filePath: string) => Promise<string | null>;
}

export interface GlossaryCheckResult {
  readonly ok: boolean;
  readonly formalTermCount: number;
  readonly avoidTermCount: number;
  readonly checkedFileCount: number;
  readonly violations: readonly GlossaryViolation[];
}

export interface TextSpan {
  readonly start: number;
  readonly end: number;
}

export function isPureAsciiTerm(term: string): boolean {
  return /^[A-Za-z0-9]+$/u.test(term);
}

export function isSameTerm(a: string, b: string): boolean {
  if (isPureAsciiTerm(a) && isPureAsciiTerm(b)) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

export function maskPreservingNewlines(segment: string): string {
  return segment.replace(/[^\r\n]/gu, " ");
}

export function stripHtmlCommentsPreservingLayout(content: string): string {
  const closed = content.replace(/<!--[\s\S]*?-->/gu, (m) =>
    maskPreservingNewlines(m),
  );
  return closed.replace(/<!--[\s\S]*$/gu, (m) => maskPreservingNewlines(m));
}

export interface CompiledTerm {
  readonly literal: string;
  readonly asciiPattern: RegExp | null;
}

interface CompiledAvoidTerm extends CompiledTerm {
  readonly replacement: string;
  readonly isPureAscii: boolean;
}

export interface CompiledGlossaryMatcher {
  readonly canPrefilterRawText: boolean;
  readonly formalTerms: readonly CompiledTerm[];
  readonly avoidTerms: readonly CompiledAvoidTerm[];
  mayContainAvoid(text: string, skipPureAscii: boolean): boolean;
}

const MATCHER_CACHE = new WeakMap<ParsedGlossary, CompiledGlossaryMatcher>();

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function buildQuickAlternationRegex(literals: readonly string[], flags: string): RegExp | null {
  if (literals.length === 0) return null;
  return new RegExp(literals.map(escapeRegExp).join("|"), flags);
}

function buildAsciiAvoidQuickRegex(literals: readonly string[]): RegExp | null {
  if (literals.length === 0) return null;
  // 独立 ASCII 词元两侧不得紧贴 [A-Za-z0-9_]；另放行字符串转义（如 \npane 掩码为空格后的场景），保证快筛是严格超集。
  const alternation = literals.map(escapeRegExp).join("|");
  return new RegExp(`(?:(?<![A-Za-z0-9_])|\\\\[bfnrtv0])(?:${alternation})(?![A-Za-z0-9_])`, "iu");
}

function compileGlossaryMatcher(glossary: ParsedGlossary): CompiledGlossaryMatcher {
  const formalTerms: CompiledTerm[] = glossary.formalTerms.map((entry) => ({
    literal: entry.term,
    asciiPattern: isPureAsciiTerm(entry.term) ? new RegExp(escapeRegExp(entry.term), "giu") : null,
  }));

  const asciiAvoidLiterals: string[] = [];
  const nonAsciiAvoidLiterals: string[] = [];
  const avoidTerms: CompiledAvoidTerm[] = glossary.avoidTerms.map((entry) => {
    const pureAscii = isPureAsciiTerm(entry.avoid);
    if (pureAscii) asciiAvoidLiterals.push(entry.avoid);
    else if (entry.avoid.length > 0) nonAsciiAvoidLiterals.push(entry.avoid);
    return {
      literal: entry.avoid,
      replacement: entry.replacement,
      isPureAscii: pureAscii,
      asciiPattern: pureAscii ? new RegExp(escapeRegExp(entry.avoid), "giu") : null,
    };
  });

  const asciiQuickRe = buildAsciiAvoidQuickRegex(asciiAvoidLiterals);
  const nonAsciiQuickRe = buildQuickAlternationRegex(nonAsciiAvoidLiterals, "u");
  // 转义/注释/标签掩码只会将部分字符替换为空格；不含空格的词不可能由空格拼出，因此可安全做原文快筛。
  const canPrefilterRawText = glossary.avoidTerms.every((entry) => !entry.avoid.includes(" "));

  return {
    canPrefilterRawText,
    formalTerms,
    avoidTerms,
    mayContainAvoid(text: string, skipPureAscii: boolean): boolean {
      if (nonAsciiQuickRe !== null && nonAsciiQuickRe.test(text)) return true;
      return !skipPureAscii && asciiQuickRe !== null && asciiQuickRe.test(text);
    },
  };
}

export function getGlossaryMatcher(glossary: ParsedGlossary): CompiledGlossaryMatcher {
  const cached = MATCHER_CACHE.get(glossary);
  if (cached !== undefined) return cached;
  const compiled = compileGlossaryMatcher(glossary);
  MATCHER_CACHE.set(glossary, compiled);
  return compiled;
}
