const CLAUDE_PASTED_TAG_TOKEN_RE =
  /<(\/?)pasted_content(?:\s+([^>]*?))?\s*>/giu;
const CLAUDE_PASTED_ID_ATTR_RE =
  /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/iu;

interface PastedTagToken {
  readonly start: number;
  readonly end: number;
  readonly isClose: boolean;
  readonly id: string | null;
}

function scanPastedTagTokens(text: string): readonly PastedTagToken[] {
  const tokens: PastedTagToken[] = [];
  CLAUDE_PASTED_TAG_TOKEN_RE.lastIndex = 0;
  let match = CLAUDE_PASTED_TAG_TOKEN_RE.exec(text);
  while (match !== null) {
    const isClose = match[1] === "/";
    const rawAttrs = match[2] ?? "";
    if (isClose || !rawAttrs.trimEnd().endsWith("/")) {
      const idMatch = CLAUDE_PASTED_ID_ATTR_RE.exec(rawAttrs);
      const id =
        idMatch !== null
          ? (idMatch[1] ?? idMatch[2] ?? idMatch[3] ?? null)
          : null;
      tokens.push({
        start: match.index,
        end: match.index + match[0].length,
        isClose,
        id,
      });
    }
    match = CLAUDE_PASTED_TAG_TOKEN_RE.exec(text);
  }
  return tokens;
}

function findSameIdCloseTokenIndex(
  tokens: readonly PastedTagToken[],
  openIdx: number,
  targetId: string,
): number {
  let depth = 1;
  for (let j = openIdx + 1; j < tokens.length; j += 1) {
    const tok = tokens[j];
    if (tok !== undefined && tok.id === targetId) {
      depth += tok.isClose ? -1 : 1;
      if (depth === 0) return j;
    }
  }
  return -1;
}

function findBalancedCloseTokenIndex(
  tokens: readonly PastedTagToken[],
  openIdx: number,
  openId: string | null,
): number {
  let depth = 1;
  for (let j = openIdx + 1; j < tokens.length; j += 1) {
    const tok = tokens[j];
    if (tok === undefined) continue;
    if (!tok.isClose) {
      depth += 1;
      continue;
    }
    if (depth === 1 && openId !== null && tok.id !== null && tok.id !== openId) {
      return -1;
    }
    depth -= 1;
    if (depth === 0) return j;
  }
  return -1;
}

function resolveMatchingCloseIndex(
  tokens: readonly PastedTagToken[],
  openIdx: number,
): number {
  const openTok = tokens[openIdx];
  if (openTok === undefined || openTok.isClose) return -1;
  if (openTok.id !== null) {
    const byId = findSameIdCloseTokenIndex(tokens, openIdx, openTok.id);
    if (byId >= 0) return byId;
  }
  return findBalancedCloseTokenIndex(tokens, openIdx, openTok.id);
}

/**
 * Unwraps only outermost paired `<pasted_content ...>...</pasted_content ...>`
 * blocks while preserving nested `<pasted_content>` examples and leaving
 * unclosed or mismatched tags verbatim.
 */
export function unwrapOutermostClaudePastedContent(text: string): string {
  const tokens = scanPastedTagTokens(text);
  if (tokens.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  let idx = 0;
  while (idx < tokens.length) {
    const openTok = tokens[idx];
    const closeIdx = resolveMatchingCloseIndex(tokens, idx);
    const closeTok = closeIdx >= 0 ? tokens[closeIdx] : undefined;
    if (openTok === undefined || closeTok === undefined) {
      idx += 1;
      continue;
    }
    parts.push(
      text.slice(cursor, openTok.start),
      text.slice(openTok.end, closeTok.start),
    );
    cursor = closeTok.end;
    idx = closeIdx + 1;
  }
  if (cursor === 0) return text;
  parts.push(text.slice(cursor));
  return parts.join("");
}
