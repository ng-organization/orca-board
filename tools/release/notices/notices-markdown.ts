const HEADING_PACKAGE_RE =
  /^ {0,3}#{2,6}[ \t]+`?((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)`?(?:[ \t]+\([^)\r\n]*\))?[ \t]*$/u;
const EXPLICIT_PACKAGE_BULLET_RE =
  /^[ \t]*[-*+][ \t]+Package:[ \t]*`?((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)`?[ \t]*$/iu;
const BACKTICKED_PACKAGE_BULLET_RE =
  /^[ \t]*[-*+][ \t]+`((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)`(?:[ \t]*(?:[:—–-][ \t].*)?)?[ \t]*$/u;
const TABLE_FIRST_CELL_PACKAGE_RE =
  /^[ \t]*\|[ \t]*`?((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)`?[ \t]*\|/u;
const TABLE_SEPARATOR_CELL_RE = /^[-:]+$/u;

const HEADING_TITLE_RE = /^ {0,3}#{2,6}[ \t]+(.+?)[ \t]*$/u;
const SOURCE_FIELD_BULLET_RE =
  /^[ \t]*[-*+][ \t]+(?:Source|URL|Repository|Homepage|Upstream):[ \t]*(.+?)[ \t]*$/iu;
const MARKDOWN_LINK_RE = /^\[([^\]]+)\]\(([^)\s]+)\)$/u;

const SOURCE_HEADER_LINE_RE =
  /^(?:Source[ \t]*:[ \t]*|(?:Adapted|Ported|Copied|Derived)[ \t]+from(?:[ \t]*:[ \t]*|[ \t]+))(.+)$/iu;
const TRAILING_MODIFIED_TAG_RE =
  /(?:[ \t]*\([^()\r\n]*\bmodified\b[^()\r\n]*\)|[ \t]*\[[^[\]\r\n]*\bmodified\b[^[\]\r\n]*\]|(?:[ \t]+-[ \t]+|[ \t]*[–—][ \t]*|[ \t]*[,;][ \t]+)modified\b[^\r\n]*)[ \t]*$/iu;

const STRUCTURAL_SECTION_TITLES: ReadonlySet<string> = new Set([
  "third-party notices",
  "bundled packages",
  "adapted / copied third-party sources",
]);

interface ActiveCodeFence {
  readonly char: "`" | "~";
  readonly length: number;
}

function detectCodeFenceOpen(line: string): ActiveCodeFence | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
  const run = match?.[1];
  const info = match?.[2] ?? "";
  if (run === undefined) return null;
  const char = run[0] === "~" ? "~" : "`";
  if (char === "`" && info.includes("`")) return null;
  return { char, length: run.length };
}

function isCodeFenceClose(line: string, fence: ActiveCodeFence): boolean {
  const trimmed = line.replace(/^ {0,3}/u, "").replace(/[ \t]+$/u, "");
  return (
    trimmed.length >= fence.length &&
    trimmed === fence.char.repeat(trimmed.length)
  );
}

function collectNonFencedMarkdownLines(markdown: string): readonly string[] {
  const result: string[] = [];
  let fence: ActiveCodeFence | null = null;
  for (const line of markdown.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
    if (fence !== null) {
      if (isCodeFenceClose(line, fence)) fence = null;
      continue;
    }
    const opened = detectCodeFenceOpen(line);
    if (opened !== null) {
      fence = opened;
      continue;
    }
    result.push(line);
  }
  return result;
}

function extractRegisteredPackageFromLine(line: string): string | null {
  const direct =
    HEADING_PACKAGE_RE.exec(line)?.[1] ??
    EXPLICIT_PACKAGE_BULLET_RE.exec(line)?.[1] ??
    BACKTICKED_PACKAGE_BULLET_RE.exec(line)?.[1];
  if (direct !== undefined) return direct;
  const tablePkg = TABLE_FIRST_CELL_PACKAGE_RE.exec(line)?.[1];
  if (tablePkg !== undefined && !TABLE_SEPARATOR_CELL_RE.test(tablePkg)) {
    return tablePkg;
  }
  return null;
}

export function parseRegisteredPackages(noticesMarkdown: string): ReadonlySet<string> {
  const registered = new Set<string>();
  for (const line of collectNonFencedMarkdownLines(noticesMarkdown)) {
    const pkg = extractRegisteredPackageFromLine(line);
    if (pkg !== null) registered.add(pkg);
  }
  return registered;
}

function unwrapInlineWrapper(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("`") && trimmed.endsWith("`")) ||
      (trimmed.startsWith("<") && trimmed.endsWith(">")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function addNormalizedSourceToken(target: Set<string>, rawToken: string): void {
  const token = unwrapInlineWrapper(rawToken);
  if (token.length === 0) return;
  target.add(token);
  if (/^https?:\/\//iu.test(token)) {
    const withoutSlash = token.replace(/\/+$/u, "");
    if (withoutSlash.length > 0) target.add(withoutSlash);
  }
}

function recordRegisteredSourceLine(target: Set<string>, line: string): void {
  const headingTitle = HEADING_TITLE_RE.exec(line)?.[1];
  if (headingTitle !== undefined) {
    const unwrapped = unwrapInlineWrapper(headingTitle);
    if (!STRUCTURAL_SECTION_TITLES.has(unwrapped.toLowerCase())) {
      addNormalizedSourceToken(target, unwrapped);
    }
    return;
  }
  const rawValue = SOURCE_FIELD_BULLET_RE.exec(line)?.[1]?.trim();
  if (rawValue === undefined || rawValue.length === 0) return;
  const linkMatch = MARKDOWN_LINK_RE.exec(rawValue);
  if (linkMatch?.[1] !== undefined && linkMatch[2] !== undefined) {
    addNormalizedSourceToken(target, linkMatch[1]);
    addNormalizedSourceToken(target, linkMatch[2]);
    return;
  }
  addNormalizedSourceToken(target, rawValue);
}

export function parseRegisteredSources(noticesMarkdown: string): ReadonlySet<string> {
  const registered = new Set<string>();
  for (const line of collectNonFencedMarkdownLines(noticesMarkdown)) {
    recordRegisteredSourceLine(registered, line);
  }
  return registered;
}

function consumeSingleHeaderComment(
  text: string,
  cursor: number,
  out: string[],
): number | null {
  if (text.startsWith("//", cursor)) {
    const newlineIdx = text.indexOf("\n", cursor + 2);
    const endIdx = newlineIdx === -1 ? text.length : newlineIdx;
    out.push(text.slice(cursor + 2, endIdx).trim());
    return newlineIdx === -1 ? text.length : newlineIdx + 1;
  }
  if (text.startsWith("/*", cursor)) {
    const closeIdx = text.indexOf("*/", cursor + 2);
    const bodyEnd = closeIdx === -1 ? text.length : closeIdx;
    for (const rawLine of text.slice(cursor + 2, bodyEnd).split(/\r?\n/u)) {
      out.push(rawLine.replace(/^[ \t]*\*+[ \t]?/u, "").trim());
    }
    return closeIdx === -1 ? text.length : closeIdx + 2;
  }
  return null;
}

function collectTopHeaderCommentLines(fileContent: string): readonly string[] {
  const text = fileContent.replace(/^\uFEFF/u, "");
  const commentLines: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const wsMatch = /^[ \t\r\n]+/u.exec(text.slice(cursor));
    if (wsMatch !== null) {
      cursor += wsMatch[0].length;
      continue;
    }
    const nextCursor = consumeSingleHeaderComment(text, cursor, commentLines);
    if (nextCursor === null) break;
    cursor = nextCursor;
  }
  return commentLines;
}

function normalizeExtractedHeaderSource(rawValue: string): string {
  const withoutCommentTail = rawValue.replace(/\*+\/[ \t]*$/u, "").trim();
  const withoutModified = withoutCommentTail.replace(TRAILING_MODIFIED_TAG_RE, "").trim();
  return unwrapInlineWrapper(withoutModified);
}

export function extractHeaderSourcesFromFile(fileContent: string): readonly string[] {
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const commentLine of collectTopHeaderCommentLines(fileContent)) {
    const rawMatch = SOURCE_HEADER_LINE_RE.exec(commentLine)?.[1];
    if (rawMatch === undefined) continue;
    const normalized = normalizeExtractedHeaderSource(rawMatch);
    if (normalized.length > 0 && !seen.has(normalized)) {
      seen.add(normalized);
      sources.push(normalized);
    }
  }
  return sources;
}
