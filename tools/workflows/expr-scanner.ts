const ALLOWED_SECRET_ACCESS_RE =
  /^\s*(?:\.\s*GITHUB_TOKEN(?![A-Za-z0-9_-])|\[\s*'GITHUB_TOKEN'\s*\])/iu;
const IDENT_START_RE = /[A-Za-z_]/u;
const IDENT_CHAR_RE = /[A-Za-z0-9_-]/u;

function consumeSingleQuotedLiteral(text: string, openIndex: number): number {
  let i = openIndex + 1;
  while (i < text.length) {
    if (text[i] !== "'") {
      i += 1;
      continue;
    }
    if (text[i + 1] === "'") {
      i += 2;
      continue;
    }
    return i + 1;
  }
  return text.length;
}

function extractExpressionBlocks(raw: string): readonly string[] {
  const blocks: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const start = raw.indexOf("${{", i);
    if (start === -1) {
      break;
    }
    const bodyStart = start + 3;
    let cursor = bodyStart;
    let closedAt = -1;
    while (cursor < raw.length) {
      if (raw[cursor] === "'") {
        cursor = consumeSingleQuotedLiteral(raw, cursor);
        continue;
      }
      if (raw[cursor] === "}" && raw[cursor + 1] === "}") {
        closedAt = cursor;
        break;
      }
      cursor += 1;
    }
    if (closedAt === -1) {
      blocks.push(raw.slice(bodyStart));
      break;
    }
    blocks.push(raw.slice(bodyStart, closedAt));
    i = closedAt + 2;
  }
  return blocks;
}

function readIdentifierEnd(text: string, start: number): number {
  let end = start + 1;
  while (end < text.length) {
    const ch = text[end];
    if (ch === undefined || !IDENT_CHAR_RE.test(ch)) {
      break;
    }
    end += 1;
  }
  return end;
}

function isPrecededByPropertyDot(text: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/u.test(text[cursor] ?? "")) {
    cursor -= 1;
  }
  return cursor >= 0 && text[cursor] === ".";
}

function describeSecretTail(tail: string): string {
  const snippet = tail.trim().slice(0, 40);
  return snippet.length > 0 ? `secrets${snippet}` : "secrets（整对象引用）";
}

function scanDisallowedSecretsInExpression(exprBody: string): readonly string[] {
  const disallowed: string[] = [];
  let i = 0;
  while (i < exprBody.length) {
    const ch = exprBody[i];
    if (ch === undefined) {
      break;
    }
    if (ch === "'") {
      i = consumeSingleQuotedLiteral(exprBody, i);
      continue;
    }
    if (!IDENT_START_RE.test(ch)) {
      i += 1;
      continue;
    }
    const end = readIdentifierEnd(exprBody, i);
    const word = exprBody.slice(i, end);
    if (
      word.toLowerCase() === "secrets" &&
      !isPrecededByPropertyDot(exprBody, i)
    ) {
      const tail = exprBody.slice(end);
      if (!ALLOWED_SECRET_ACCESS_RE.test(tail)) {
        disallowed.push(describeSecretTail(tail));
      }
    }
    i = end;
  }
  return disallowed;
}

export function findDisallowedSecretsInString(raw: string): readonly string[] {
  const disallowed: string[] = [];
  for (const exprBody of extractExpressionBlocks(raw)) {
    disallowed.push(...scanDisallowedSecretsInExpression(exprBody));
  }
  return disallowed;
}
