import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";

type ConfigPathEntryValue = string | readonly string[];

export interface ConfigPathEntry {
  readonly section: string;
  readonly key: string;
  readonly value: ConfigPathEntryValue;
}

type MultilineQuote = '"""' | "'''" | null;

const NAMED_TOML_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  '"': '\\"',
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

function escapeTomlString(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charAt(i);
    const named = Object.hasOwn(NAMED_TOML_ESCAPES, ch) ? NAMED_TOML_ESCAPES[ch] : undefined;
    if (named !== undefined) {
      out += named;
    } else {
      const code = value.charCodeAt(i);
      out += code <= 0x1f || code === 0x7f ? `\\u${code.toString(16).padStart(4, "0")}` : ch;
    }
  }
  return out;
}

function formatTomlValue(value: ConfigPathEntryValue): string {
  if (typeof value === "string") return `"${escapeTomlString(value)}"`;
  return `[${value.map((item) => `"${escapeTomlString(item)}"`).join(", ")}]`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

function getSectionPath(section: string): readonly string[] {
  return section.split(".").map((part) => part.trim()).filter((part) => part.length > 0);
}

function normalizeSectionHeader(section: string): string {
  return getSectionPath(section).join(".");
}

function readOwnProp(record: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(record, key) ? Object.getOwnPropertyDescriptor(record, key)?.value : undefined;
}

function readOwnSectionTable(parsed: Readonly<Record<string, unknown>>, section: string): Readonly<Record<string, unknown>> | null {
  const path = getSectionPath(section);
  if (path.length === 0) return null;
  let current: unknown = parsed;
  for (const segment of path) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) return null;
    current = readOwnProp(current, segment);
  }
  return isPlainRecord(current) ? current : null;
}

function canTargetSection(parsed: Readonly<Record<string, unknown>>, section: string): boolean {
  const path = getSectionPath(section);
  if (path.length === 0) return false;
  let current: unknown = parsed;
  for (const segment of path) {
    if (!isPlainRecord(current)) return false;
    if (!Object.hasOwn(current, segment)) return true;
    current = readOwnProp(current, segment);
  }
  return isPlainRecord(current);
}

function hasSectionKey(parsed: Readonly<Record<string, unknown>>, section: string, key: string): boolean {
  const secVal = readOwnSectionTable(parsed, section);
  return secVal !== null && Object.hasOwn(secVal, key);
}

function tomlValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => tomlValuesEqual(item, b[idx]));
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length && keysA.every((k) => Object.hasOwn(b, k) && tomlValuesEqual(readOwnProp(a, k), readOwnProp(b, k)));
  }
  return false;
}

function preservesExistingValues(before: unknown, after: unknown): boolean {
  if (!isPlainRecord(before)) return tomlValuesEqual(before, after);
  if (!isPlainRecord(after)) return false;
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) return false;
    if (!preservesExistingValues(readOwnProp(before, key), readOwnProp(after, key))) return false;
  }
  return true;
}

function countCharRun(line: string, startIdx: number, ch: string): number {
  let runEnd = startIdx;
  while (runEnd < line.length && line.charAt(runEnd) === ch) runEnd += 1;
  return runEnd;
}

function advanceMultilineQuote(line: string, state: MultilineQuote, startIdx: number): { readonly quote: MultilineQuote; readonly nextIdx: number } {
  const ch = state === '"""' ? '"' : "'";
  let i = startIdx;
  while (i < line.length) {
    if (state === '"""' && line.charAt(i) === "\\") {
      i += 2;
      continue;
    }
    if (line.charAt(i) !== ch) {
      i += 1;
      continue;
    }
    const runEnd = countCharRun(line, i, ch);
    if (runEnd - i >= 3) return { quote: runEnd - i <= 5 ? null : state, nextIdx: runEnd };
    i = runEnd;
  }
  return { quote: state, nextIdx: line.length };
}

function scanSingleQuoted(line: string, quote: '"' | "'", startIdx: number): number {
  let i = startIdx + 1;
  while (i < line.length) {
    if (quote === '"' && line.charAt(i) === "\\") i += 2;
    else if (line.charAt(i) === quote) return i + 1;
    else i += 1;
  }
  return line.length;
}

function scanLineMultilineState(line: string, initial: MultilineQuote): MultilineQuote {
  let state: MultilineQuote = initial;
  let i = 0;
  while (i < line.length) {
    if (state !== null) {
      const next = advanceMultilineQuote(line, state, i);
      state = next.quote;
      i = next.nextIdx;
    } else if (line.charAt(i) === "#") {
      break;
    } else if (line.startsWith('"""', i)) {
      state = '"""';
      i += 3;
    } else if (line.startsWith("'''", i)) {
      state = "'''";
      i += 3;
    } else if (line.charAt(i) === '"' || line.charAt(i) === "'") {
      i = scanSingleQuoted(line, line.charAt(i) === '"' ? '"' : "'", i);
    } else {
      i += 1;
    }
  }
  return state;
}

function isSectionHeaderLine(line: string, section: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[") || trimmed.startsWith("[[")) return false;
  const closeIdx = trimmed.indexOf("]");
  if (closeIdx <= 1) return false;
  const inside = trimmed.slice(1, closeIdx).trim();
  if (normalizeSectionHeader(inside) !== normalizeSectionHeader(section)) return false;
  const tail = trimmed.slice(closeIdx + 1).trim();
  return tail.length === 0 || tail.startsWith("#");
}

function findSectionHeaderIndex(lines: readonly string[], section: string): number {
  let multilineState: MultilineQuote = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (multilineState === null && isSectionHeaderLine(line, section)) return i;
    multilineState = scanLineMultilineState(line, multilineState);
  }
  return -1;
}

function groupUniqueEntriesBySection(
  parsed: Readonly<Record<string, unknown>>,
  entries: readonly ConfigPathEntry[],
): Map<string, ConfigPathEntry[]> {
  const seen = new Set<string>();
  const grouped = new Map<string, ConfigPathEntry[]>();
  for (const entry of entries) {
    if (hasSectionKey(parsed, entry.section, entry.key)) continue;
    const dedupeKey = `${normalizeSectionHeader(entry.section)}\0${entry.key}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const list = grouped.get(entry.section) ?? [];
    list.push(entry);
    grouped.set(entry.section, list);
  }
  return grouped;
}

function appendSectionBlock(base: string, sectionBlock: string, eol: string): string {
  const sep = base.length === 0 ? "" : base.endsWith(`${eol}${eol}`) ? "" : base.endsWith(eol) ? eol : `${eol}${eol}`;
  return `${base}${sep}${sectionBlock}${eol}`;
}

function tryParseCandidateToml(candidateText: string): Record<string, unknown> | null {
  try {
    return parseToml(candidateText);
  } catch (err: unknown) {
    if (err instanceof TomlError) return null;
    throw err;
  }
}

function tryBuildSectionCandidate(
  currentText: string,
  currentParsed: Readonly<Record<string, unknown>>,
  section: string,
  sectionEntries: readonly ConfigPathEntry[],
  eol: string,
): { readonly text: string; readonly parsed: Record<string, unknown> } | null {
  if (!canTargetSection(currentParsed, section)) return null;
  const lines = currentText.length > 0 ? currentText.split(eol) : [];
  const headerIdx = findSectionHeaderIndex(lines, section);
  const newLines = sectionEntries.map((e) => `${e.key} = ${formatTomlValue(e.value)}`);
  let candidateText: string;
  if (headerIdx >= 0) {
    candidateText = [...lines.slice(0, headerIdx + 1), ...newLines, ...lines.slice(headerIdx + 1)].join(eol);
  } else if (readOwnSectionTable(currentParsed, section) === null) {
    candidateText = appendSectionBlock(currentText, `[${section}]${eol}${newLines.join(eol)}`, eol);
  } else {
    return null;
  }

  const candidateParsed = tryParseCandidateToml(candidateText);
  if (candidateParsed === null) return null;
  if (!preservesExistingValues(currentParsed, candidateParsed)) return null;
  for (const entry of sectionEntries) {
    const secTable = readOwnSectionTable(candidateParsed, entry.section);
    if (secTable === null || !Object.hasOwn(secTable, entry.key)) return null;
    if (!tomlValuesEqual(readOwnProp(secTable, entry.key), entry.value)) return null;
  }
  return { text: candidateText, parsed: candidateParsed };
}

function computeTomlPatch(
  existingText: string,
  entries: readonly ConfigPathEntry[],
): { readonly text: string; readonly updatedKeys: readonly string[] } | null {
  const parsedBefore = existingText.trim().length > 0 ? parseToml(existingText) : {};
  const grouped = groupUniqueEntriesBySection(parsedBefore, entries);
  if (grouped.size === 0) return null;

  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  let currentText = existingText;
  let currentParsed: Record<string, unknown> = parsedBefore;
  const updatedKeys: string[] = [];

  for (const [section, sectionEntries] of grouped) {
    const next = tryBuildSectionCandidate(currentText, currentParsed, section, sectionEntries, eol);
    if (next === null) continue;
    currentText = next.text;
    currentParsed = next.parsed;
    for (const entry of sectionEntries) updatedKeys.push(`${entry.section}.${entry.key}`);
  }

  if (updatedKeys.length === 0 || currentText === existingText) return null;
  return { text: currentText, updatedKeys };
}

/**
 * Computes updated TOML text by inserting missing `[section]` keys while
 * preserving existing comments, formatting, and hand-written values.
 * Returns `null` when no change is needed or no entry can be applied safely.
 */
export function applyMissingConfigTomlEntries(
  existingText: string,
  entries: readonly ConfigPathEntry[],
): string | null {
  return computeTomlPatch(existingText, entries)?.text ?? null;
}

export function patchConfigTomlPaths(
  configFilePath: string,
  entries: readonly ConfigPathEntry[],
): { readonly changed: boolean; readonly updatedKeys: readonly string[] } {
  assertNotOwnerCopyInIsolatedRun({ files: [configFilePath] });
  if (entries.length === 0) return { changed: false, updatedKeys: [] };
  const existing = existsSync(configFilePath) ? readFileSync(configFilePath, "utf8") : "";
  const patched = computeTomlPatch(existing, entries);
  if (patched === null) return { changed: false, updatedKeys: [] };

  const dirPath = dirname(configFilePath);
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const tmpPath = join(dirPath, `.config.toml.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "w", 0o600);
    writeSync(fd, patched.text, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, configFilePath);
  } catch (err: unknown) {
    if (fd !== null) closeSync(fd);
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return { changed: true, updatedKeys: patched.updatedKeys };
}
