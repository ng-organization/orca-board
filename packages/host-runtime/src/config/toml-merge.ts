function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeConfigRecords(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, overrideValue] of Object.entries(override)) {
    const baseValue = result[key];
    result[key] =
      isPlainRecord(baseValue) && isPlainRecord(overrideValue)
        ? mergeConfigRecords(baseValue, overrideValue)
        : overrideValue;
  }
  return result;
}

function stripTomlComment(line: string): string {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\" && quote === '"') {
      escaped = true;
    } else if (quote === null && (ch === '"' || ch === "'")) {
      quote = ch;
    } else if (quote !== null && ch === quote) {
      quote = null;
    } else if (quote === null && ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

const TOML_BASIC_ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

function readUnicodeEscape(
  raw: string,
  start: number,
  digits: number,
): { readonly value: string; readonly next: number } | null {
  const hex = raw.slice(start, start + digits);
  if (hex.length !== digits || !/^[0-9a-fA-F]+$/u.test(hex)) return null;
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
  return { value: String.fromCodePoint(codePoint), next: start + digits };
}

function readBasicEscape(
  raw: string,
  index: number,
): { readonly value: string; readonly next: number } | null {
  const esc = raw[index + 1];
  if (esc === undefined) return null;
  if (esc === "u") return readUnicodeEscape(raw, index + 2, 4);
  if (esc === "U") return readUnicodeEscape(raw, index + 2, 8);
  return { value: TOML_BASIC_ESCAPES[esc] ?? esc, next: index + 2 };
}

function readQuotedSegment(
  raw: string,
  start: number,
  quote: '"' | "'",
): { readonly value: string; readonly next: number } | null {
  let out = "";
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === undefined) break;
    if (quote === '"' && ch === "\\") {
      const decoded = readBasicEscape(raw, i);
      if (decoded === null) return null;
      out += decoded.value;
      i = decoded.next;
      continue;
    }
    if (ch === quote) {
      return { value: out, next: i + 1 };
    }
    out += ch;
    i += 1;
  }
  return null;
}

function readBareSegment(
  raw: string,
  start: number,
): { readonly value: string; readonly next: number } {
  let i = start;
  while (i < raw.length && raw[i] !== ".") {
    i += 1;
  }
  return { value: raw.slice(start, i).trim(), next: i };
}

function skipSpaces(raw: string, start: number): number {
  let i = start;
  while (i < raw.length && /\s/u.test(raw[i] ?? "")) i += 1;
  return i;
}

function readNextKeySegment(
  raw: string,
  start: number,
): { readonly value: string; readonly next: number } | null {
  const ch = raw[start];
  if (ch === '"' || ch === "'") return readQuotedSegment(raw, start, ch);
  const bare = readBareSegment(raw, start);
  return bare.value.length > 0 ? bare : null;
}

/**
 * Parses a TOML dotted key path (supporting bare, basic double-quoted, and
 * literal single-quoted segments) into unquoted segment strings.
 */
export function parseTomlKeyPath(raw: string): readonly string[] | null {
  const segments: string[] = [];
  let i = skipSpaces(raw, 0);
  while (i < raw.length) {
    const parsed = readNextKeySegment(raw, i);
    if (parsed === null) return null;
    segments.push(parsed.value);
    i = skipSpaces(raw, parsed.next);
    if (i >= raw.length) break;
    if (raw[i] !== ".") return null;
    i = skipSpaces(raw, i + 1);
    if (i >= raw.length) return null;
  }
  return segments.length > 0 ? segments : null;
}

export function parseTomlTableHeader(line: string): {
  readonly isArrayTable: boolean;
  readonly path: readonly string[];
} | null {
  const trimmed = stripTomlComment(line).trim();
  if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) {
    const path = parseTomlKeyPath(trimmed.slice(2, -2).trim());
    return path !== null ? { isArrayTable: true, path } : null;
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const path = parseTomlKeyPath(trimmed.slice(1, -1).trim());
    return path !== null ? { isArrayTable: false, path } : null;
  }
  return null;
}

function matchesSectionPath(
  sectionPath: readonly string[],
  targetPath: readonly string[],
): boolean {
  if (sectionPath.length !== targetPath.length) {
    return false;
  }
  return sectionPath.every((seg, idx) => seg === targetPath[idx]);
}

function readAssignmentPath(trimmed: string): readonly string[] | null {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let eqIdx = -1;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\" && quote === '"') {
      escaped = true;
    } else if (quote === null && (ch === '"' || ch === "'")) {
      quote = ch;
    } else if (quote !== null && ch === quote) {
      quote = null;
    } else if (quote === null && ch === "=") {
      eqIdx = i;
      break;
    }
  }
  if (eqIdx <= 0) {
    return null;
  }
  return parseTomlKeyPath(trimmed.slice(0, eqIdx).trim());
}

function isTargetPathMatch(
  sectionPath: readonly string[],
  arrayIndex: number | null,
  keyPath: readonly string[],
  target: readonly string[],
): boolean {
  const fullPath =
    arrayIndex === null
      ? [...sectionPath, ...keyPath]
      : [...sectionPath, String(arrayIndex), ...keyPath];
  if (matchesSectionPath(fullPath, target)) {
    return true;
  }
  return (
    target.length > 0 &&
    fullPath.length > target.length &&
    matchesSectionPath(fullPath.slice(0, target.length), target)
  );
}

interface TomlScanState {
  currentSection: readonly string[];
  currentArrayIndex: number | null;
  sectionMatchLine: number | null;
  readonly arrayCounters: Map<string, number>;
}

/** Inserts the current element index after every array-of-tables segment a nested header passes through. */
function resolveHeaderPath(path: readonly string[], arrayCounters: ReadonlyMap<string, number>): readonly string[] {
  const resolved: string[] = [];
  path.forEach((segment, index) => {
    resolved.push(segment);
    const arrayIndex = index < path.length - 1 ? arrayCounters.get(resolved.join("\0")) : undefined;
    if (arrayIndex !== undefined) resolved.push(String(arrayIndex));
  });
  return resolved;
}

function applyTableHeader(
  header: { readonly isArrayTable: boolean; readonly path: readonly string[] },
  lineNumber: number,
  target: readonly string[],
  state: TomlScanState,
): void {
  state.currentSection = resolveHeaderPath(header.path, state.arrayCounters);
  if (header.isArrayTable) {
    const key = state.currentSection.join("\0");
    const nextIdx = (state.arrayCounters.get(key) ?? -1) + 1;
    state.arrayCounters.set(key, nextIdx);
    state.currentArrayIndex = nextIdx;
  } else {
    state.currentArrayIndex = null;
  }
  if (matchesSectionPath(state.currentSection, target)) {
    state.sectionMatchLine = lineNumber;
  }
}

/**
 * Locates the 1-based line number of a config field path inside a TOML source
 * string so Zod validation errors can point directly to the offending line.
 */
export function findTomlPathLine(
  tomlText: string,
  path: readonly PropertyKey[],
): number | null {
  const target = path.map((segment) => String(segment));
  if (target.length === 0) {
    return 1;
  }
  const lines = tomlText.split(/\r?\n/u);
  const state: TomlScanState = {
    currentSection: [],
    currentArrayIndex: null,
    sectionMatchLine: null,
    arrayCounters: new Map<string, number>(),
  };

  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    const trimmed = stripTomlComment(lines[i] ?? "").trim();
    if (trimmed.length === 0) {
      continue;
    }
    const header = parseTomlTableHeader(trimmed);
    if (header !== null) {
      applyTableHeader(header, lineNumber, target, state);
      continue;
    }
    const assignPath = readAssignmentPath(trimmed);
    if (
      assignPath !== null &&
      isTargetPathMatch(
        state.currentSection,
        state.currentArrayIndex,
        assignPath,
        target,
      )
    ) {
      return lineNumber;
    }
  }
  return state.sectionMatchLine;
}
