import { readTextFile } from "./board-files-test-fixture.ts";
import { parseCss, type CssParseResult } from "./css-declarations-test-fixture.ts";

type CssDeclaration = CssParseResult["declarations"][number];

export interface StandaloneDvhAuditResult {
  readonly baseDvhCount: number;
  readonly violations: readonly string[];
}

export interface ViewportMediaContext {
  readonly viewportWidthPx: number;
  readonly displayMode: "browser" | "standalone" | "fullscreen";
}

export interface CascadeDeclarationEntry {
  readonly filePath: string;
  readonly declaration: CssDeclaration;
}

export interface ResolvedCascadeDeclaration {
  readonly filePath: string;
  readonly line: number;
  readonly selector: string;
  readonly property: string;
  readonly value: string;
}

export const DVH_VALUE_RE = /(?:^|[^A-Za-z])dvh\b/iu;
const VH_VALUE_RE = /(?:^|[^A-Za-z])vh\b/iu;
const STANDALONE_CONDITION = "(display-mode: standalone)";
const FULLSCREEN_CONDITION = "(display-mode: fullscreen)";
const LOCAL_IMPORT_RE = /^@import\s+["'](\.[^"']+\.css)["']/iu;
const MAX_WIDTH_RE = /^\(max-width:\s*(\d+(?:\.\d+)?)px\)$/u;
const MIN_WIDTH_RE = /^\(min-width:\s*(\d+(?:\.\d+)?)px\)$/u;
const RANGE_WIDTH_RE = /^\(width\s*(<=|<|>=|>)\s*(\d+(?:\.\d+)?)px\)$/u;
const DISPLAY_MODE_RE = /^\(display-mode:\s*([a-z-]+)\)$/u;

function normalizeWhitespace(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote.length > 0) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function normalizeMediaCondition(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/\(\s+/gu, "(")
    .replace(/\s+\)/gu, ")")
    .replace(/\s*:\s*/gu, ": ");
}

function sortedUnique(items: readonly string[]): readonly string[] {
  return [...new Set(items)].sort((a, b) => a.localeCompare(b));
}

function parseMediaQueryList(mediaAtRule: string): readonly (readonly string[])[] {
  const body = mediaAtRule.replace(/^@media\s+/iu, "");
  return splitTopLevelCommas(body)
    .map((branch) =>
      sortedUnique(
        branch
          .split(/\band\b/iu)
          .map(normalizeMediaCondition)
          .filter((part) => part.length > 0),
      ),
    )
    .filter((branch) => branch.length > 0);
}

function expandMediaAtRules(atRules: readonly string[]): readonly (readonly string[])[] {
  const mediaRules = atRules.filter((rule) => /^@media\b/iu.test(rule.trim()));
  let branches: (readonly string[])[] = [[]];
  for (const mediaRule of mediaRules) {
    const nextGroups = parseMediaQueryList(mediaRule);
    const expanded: (readonly string[])[] = [];
    for (const existing of branches) {
      for (const group of nextGroups) {
        expanded.push(sortedUnique([...existing, ...group]));
      }
    }
    branches = expanded;
  }
  return branches;
}

function branchKey(conditions: readonly string[]): string {
  return conditions.join(" and ");
}

function getNonMediaAtRulesKey(atRules: readonly string[]): string {
  return atRules
    .filter((rule) => !/^@media\b/iu.test(rule.trim()))
    .map(normalizeWhitespace)
    .join("\n");
}

function isStandaloneCondition(condition: string): boolean {
  return condition === STANDALONE_CONDITION || condition === FULLSCREEN_CONDITION;
}

function hasStandaloneCondition(branches: readonly (readonly string[])[]): boolean {
  return branches.some((branch) => branch.some(isStandaloneCondition));
}

function splitSelectors(selector: string): readonly string[] {
  return splitTopLevelCommas(selector)
    .map(normalizeWhitespace)
    .filter((item) => item.length > 0);
}

function selectorCovers(overrideSelector: string, baseSelector: string): boolean {
  const overrideSet = new Set(splitSelectors(overrideSelector));
  const baseSelectors = splitSelectors(baseSelector);
  return baseSelectors.length > 0 && baseSelectors.every((item) => overrideSet.has(item));
}

function branchStaysWithinBaseScope(
  overrideBranch: readonly string[],
  baseBranches: readonly (readonly string[])[],
): boolean {
  if (!overrideBranch.some(isStandaloneCondition)) return false;
  const overrideConditions = new Set(overrideBranch);
  return baseBranches.some((baseBranch) =>
    baseBranch.every((condition) => overrideConditions.has(condition)),
  );
}

function buildExpectedStandaloneKeys(baseBranches: readonly (readonly string[])[]): readonly string[] {
  const keys: string[] = [];
  for (const branch of baseBranches) {
    keys.push(branchKey(sortedUnique([...branch, STANDALONE_CONDITION])));
    keys.push(branchKey(sortedUnique([...branch, FULLSCREEN_CONDITION])));
  }
  return sortedUnique(keys);
}

function isMatchingStandaloneCandidate(
  baseDecl: CssDeclaration,
  overrideDecl: CssDeclaration,
  baseBranches: readonly (readonly string[])[],
  baseNonMediaKey: string,
): readonly (readonly string[])[] | null {
  if (overrideDecl.line <= baseDecl.line) return null;
  if (overrideDecl.property !== baseDecl.property) return null;
  if (!selectorCovers(overrideDecl.selector, baseDecl.selector)) return null;
  if (DVH_VALUE_RE.test(overrideDecl.value) || !VH_VALUE_RE.test(overrideDecl.value)) return null;
  if (getNonMediaAtRulesKey(overrideDecl.atRules) !== baseNonMediaKey) return null;
  const overrideBranches = expandMediaAtRules(overrideDecl.atRules);
  if (overrideBranches.length === 0) return null;
  if (!overrideBranches.every((branch) => branchStaysWithinBaseScope(branch, baseBranches))) {
    return null;
  }
  return overrideBranches;
}

function collectCoveredStandaloneKeys(
  baseDecl: CssDeclaration,
  declarations: readonly CssDeclaration[],
  baseBranches: readonly (readonly string[])[],
): ReadonlySet<string> {
  const baseNonMediaKey = getNonMediaAtRulesKey(baseDecl.atRules);
  const covered = new Set<string>();
  for (const candidate of declarations) {
    const branches = isMatchingStandaloneCandidate(baseDecl, candidate, baseBranches, baseNonMediaKey);
    if (branches === null) continue;
    for (const branch of branches) {
      covered.add(branchKey(branch));
    }
  }
  return covered;
}

export function auditStandaloneDvhOverrides(
  filePath: string,
  declarations: readonly CssDeclaration[],
): StandaloneDvhAuditResult {
  const violations: string[] = [];
  let baseDvhCount = 0;
  for (const decl of declarations) {
    if (!DVH_VALUE_RE.test(decl.value)) continue;
    const baseBranches = expandMediaAtRules(decl.atRules);
    if (hasStandaloneCondition(baseBranches)) {
      violations.push(
        `${filePath}:${String(decl.line)} ${decl.selector} ${decl.property}: ${decl.value} uses dvh inside standalone/fullscreen media query`,
      );
      continue;
    }
    baseDvhCount += 1;
    const expectedKeys = buildExpectedStandaloneKeys(baseBranches);
    const coveredKeys = collectCoveredStandaloneKeys(decl, declarations, baseBranches);
    const missingKeys = expectedKeys.filter((key) => !coveredKeys.has(key));
    if (missingKeys.length > 0) {
      violations.push(
        `${filePath}:${String(decl.line)} ${decl.selector} ${decl.property}: ${decl.value} missing later vh override for ${missingKeys.join("; ")}`,
      );
    }
  }
  return { baseDvhCount, violations };
}

function evaluateRangeWidth(op: string, limit: number, viewportWidthPx: number): boolean {
  if (op === "<=") return viewportWidthPx <= limit;
  if (op === "<") return viewportWidthPx < limit;
  if (op === ">=") return viewportWidthPx >= limit;
  return viewportWidthPx > limit;
}

function evaluateMediaCondition(condition: string, context: ViewportMediaContext): boolean {
  const displayMode = DISPLAY_MODE_RE.exec(condition);
  if (displayMode !== null) return displayMode[1] === context.displayMode;
  const maxWidth = MAX_WIDTH_RE.exec(condition);
  if (maxWidth !== null) return context.viewportWidthPx <= Number(maxWidth[1]);
  const minWidth = MIN_WIDTH_RE.exec(condition);
  if (minWidth !== null) return context.viewportWidthPx >= Number(minWidth[1]);
  const rangeWidth = RANGE_WIDTH_RE.exec(condition);
  if (rangeWidth !== null) {
    return evaluateRangeWidth(rangeWidth[1] ?? "", Number(rangeWidth[2]), context.viewportWidthPx);
  }
  return false;
}

function matchesViewportMediaContext(
  atRules: readonly string[],
  context: ViewportMediaContext,
): boolean {
  if (getNonMediaAtRulesKey(atRules).length > 0) return false;
  const branches = expandMediaAtRules(atRules);
  return branches.some((branch) =>
    branch.every((condition) => evaluateMediaCondition(condition, context)),
  );
}

export function loadStylesCascadeDeclarations(
  stylesCss: string,
  stylesUrl: URL,
): readonly CascadeDeclarationEntry[] {
  const entries: CascadeDeclarationEntry[] = [];
  for (const atRule of parseCss(stylesCss).atRules) {
    const match = LOCAL_IMPORT_RE.exec(atRule.prelude.trim());
    if (match === null) continue;
    const importRelPath = match[1] ?? "";
    const fileUrl = new URL(importRelPath, stylesUrl);
    const parsed = parseCss(readTextFile(fileUrl));
    for (const declaration of parsed.declarations) {
      entries.push({ filePath: importRelPath, declaration });
    }
  }
  for (const declaration of parseCss(stylesCss).declarations) {
    entries.push({ filePath: "./styles.css", declaration });
  }
  return entries;
}

export function resolveCascadePropertyValue(
  entries: readonly CascadeDeclarationEntry[],
  context: ViewportMediaContext,
  targetSelectors: readonly string[],
  property: string,
): ResolvedCascadeDeclaration | undefined {
  const selectorSet = new Set(targetSelectors.map(normalizeWhitespace));
  let winner: ResolvedCascadeDeclaration | undefined;
  for (const entry of entries) {
    const { declaration } = entry;
    if (declaration.property !== property) continue;
    if (!splitSelectors(declaration.selector).some((sel) => selectorSet.has(sel))) continue;
    if (!matchesViewportMediaContext(declaration.atRules, context)) continue;
    winner = {
      filePath: entry.filePath,
      line: declaration.line,
      selector: declaration.selector,
      property: declaration.property,
      value: declaration.value,
    };
  }
  return winner;
}
