import type { UnsentDrafts } from "../delivery/unsent-drafts.ts";

export interface ComposerQuote {
  readonly text: string;
  readonly fromCode: boolean;
}

export interface QuoteDraftsController {
  readonly getQuotes: (agentId: string) => readonly ComposerQuote[];
  readonly addQuote: (agentId: string, quote: ComposerQuote) => void;
  readonly removeQuote: (agentId: string, index: number) => void;
  readonly markQuotesSent: (agentId: string, sentQuotes: readonly ComposerQuote[]) => void;
  /** Clears quotes and every other unsent draft (sign-out). */
  readonly clearAll: () => void;
  /** True when any agent still has quotes or any other unsent draft. */
  readonly hasAnyQuotes?: () => boolean;
  readonly unsent: UnsentDrafts;
}

export interface ParsedLeadingQuote {
  readonly previewLine: string;
  readonly fromCode: boolean;
}

export interface ParsedQuotedOwnerText {
  readonly quotes: readonly ParsedLeadingQuote[];
  readonly body: string;
}

const FENCE_OPEN_RE = /^(`{3,})(.*)$/u;

export function appendComposerQuote(
  quotes: readonly ComposerQuote[],
  quote: ComposerQuote,
): readonly ComposerQuote[] {
  return [...quotes, { text: quote.text, fromCode: quote.fromCode }];
}

export function removeComposerQuoteAt(
  quotes: readonly ComposerQuote[],
  index: number,
): readonly ComposerQuote[] {
  if (index < 0 || index >= quotes.length) return quotes;
  return [...quotes.slice(0, index), ...quotes.slice(index + 1)];
}

function quoteValueKey(quote: ComposerQuote): string {
  return `${quote.fromCode ? "1" : "0"}:${quote.text}`;
}

export function removeSentComposerQuotes(
  current: readonly ComposerQuote[],
  sent: readonly ComposerQuote[],
): readonly ComposerQuote[] {
  if (sent.length === 0 || current.length === 0) return current;
  const byRef = new Map<ComposerQuote, number>();
  for (const item of sent) {
    byRef.set(item, (byRef.get(item) ?? 0) + 1);
  }
  const afterRef = current.filter((item) => {
    const count = byRef.get(item) ?? 0;
    if (count <= 0) return true;
    byRef.set(item, count - 1);
    return false;
  });
  const byValue = new Map<string, number>();
  for (const [item, count] of byRef) {
    if (count <= 0) continue;
    const key = quoteValueKey(item);
    byValue.set(key, (byValue.get(key) ?? 0) + count);
  }
  if (byValue.size === 0) return afterRef;
  return afterRef.filter((item) => {
    const key = quoteValueKey(item);
    const count = byValue.get(key) ?? 0;
    if (count <= 0) return true;
    byValue.set(key, count - 1);
    return false;
  });
}

export function updateQuoteListForKey<TKey>(
  byKey: ReadonlyMap<TKey, readonly ComposerQuote[]>,
  key: TKey,
  updater: (prev: readonly ComposerQuote[]) => readonly ComposerQuote[],
): ReadonlyMap<TKey, readonly ComposerQuote[]> {
  const prev = byKey.get(key) ?? [];
  const nextList = updater(prev);
  if (nextList === prev) return byKey;
  const next = new Map(byKey);
  if (nextList.length === 0) next.delete(key);
  else next.set(key, nextList);
  return next;
}

function stripEdgeBlankLines(raw: string): readonly string[] {
  const lines = raw.replace(/\r\n/gu, "\n").split("\n");
  let start = 0;
  while (start < lines.length && (lines[start] ?? "").trim().length === 0) {
    start += 1;
  }
  let end = lines.length;
  while (end > start && (lines[end - 1] ?? "").trim().length === 0) {
    end -= 1;
  }
  return lines.slice(start, end);
}

/**
 * Extracts the first non-empty trimmed line of a quote for single-line preview strips.
 */
export function extractQuotePreviewLine(raw: string): string {
  for (const line of raw.replace(/\r\n?/gu, "\n").split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}

function longestBacktickRun(lines: readonly string[]): number {
  let maxRun = 0;
  for (const line of lines) {
    for (const match of line.matchAll(/`+/gu)) {
      if (match[0].length > maxRun) {
        maxRun = match[0].length;
      }
    }
  }
  return maxRun;
}

function formatSingleQuote(quote: ComposerQuote): string | null {
  const lines = stripEdgeBlankLines(quote.text);
  if (lines.length === 0) return null;

  if (quote.fromCode) {
    const fence = "`".repeat(Math.max(3, longestBacktickRun(lines) + 1));
    const body = lines.map((line) => (line.length === 0 ? ">" : `> ${line}`));
    return [`> ${fence}`, ...body, `> ${fence}`].join("\n");
  }

  return lines.map((line) => (line.trim().length === 0 ? ">" : `> ${line}`)).join("\n");
}

export function formatQuotedMessage(
  quotes: readonly ComposerQuote[],
  text: string,
): string {
  if (quotes.length === 0) return text;

  const blocks = quotes
    .map(formatSingleQuote)
    .filter((block): block is string => block !== null);
  if (blocks.length === 0) return text;

  const quoteSection = blocks.join("\n\n");
  if (text.trim().length === 0) return quoteSection;
  return `${quoteSection}\n\n${text}`;
}

function stripQuoteLinePrefix(line: string): string | null {
  if (line === ">") return "";
  if (line.startsWith("> ")) return line.slice(2);
  return null;
}

function parseSingleQuoteBlockLines(innerLines: readonly string[]): ParsedLeadingQuote | null {
  const firstInner = innerLines[0]?.trim() ?? "";
  const fenceMatch = FENCE_OPEN_RE.exec(firstInner);
  if (fenceMatch?.[1] !== undefined && innerLines.length >= 2) {
    const fence = fenceMatch[1];
    const lastInner = innerLines.at(-1)?.trim() ?? "";
    if (lastInner === fence) {
      const codeLines = innerLines.slice(1, -1);
      const previewLine = extractQuotePreviewLine(codeLines.join("\n"));
      return previewLine.length > 0 ? { previewLine, fromCode: true } : null;
    }
  }
  const previewLine = extractQuotePreviewLine(innerLines.join("\n"));
  return previewLine.length > 0 ? { previewLine, fromCode: false } : null;
}

function readNextQuoteBlockAt(
  lines: readonly string[],
  startIndex: number,
): { readonly quote: ParsedLeadingQuote; readonly endIndex: number } | null {
  const innerLines: string[] = [];
  let idx = startIndex;
  while (idx < lines.length) {
    const stripped = stripQuoteLinePrefix(lines[idx] ?? "");
    if (stripped === null) break;
    innerLines.push(stripped);
    idx += 1;
  }
  if (innerLines.length === 0) return null;
  if (idx < lines.length && (lines[idx] ?? "") !== "") return null;
  const quote = parseSingleQuoteBlockLines(innerLines);
  return quote !== null ? { quote, endIndex: idx } : null;
}

/**
 * Parses leading `> ...` and `> ``` ` quote blocks generated by `formatQuotedMessage`
 * at the very start of an owner message, without touching `>` lines mid-message.
 */
export function parseLeadingQuotedMessage(rawText: string): ParsedQuotedOwnerText {
  if (!rawText.startsWith(">")) return { quotes: [], body: rawText };
  const lines = rawText.replace(/\r\n?/gu, "\n").split("\n");
  const quotes: ParsedLeadingQuote[] = [];
  let cursor = 0;

  while (cursor < lines.length) {
    const parsedBlock = readNextQuoteBlockAt(lines, cursor);
    if (parsedBlock === null) break;
    quotes.push(parsedBlock.quote);
    cursor = parsedBlock.endIndex + 1;
  }

  return quotes.length > 0
    ? { quotes, body: lines.slice(cursor).join("\n") }
    : { quotes: [], body: rawText };
}
