import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

// #630 验收测试：防止 e2e 测试在等待「读取中」可见后立刻同步断言 *Calls() 调用次数，
// 避免 UI 先渲染读取中、请求稍后经异步链路到达测试桩时引发偶发失败。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const REGEX_PREFIX_KEYWORDS = new Set(["return", "throw", "case", "in", "instanceof", "typeof", "void", "delete", "new", "of", "await", "yield", "do", "else"]);
const NO_REGEX_AFTER_PUNCT = new Set([")", "]", "++", "--"]);
const TWO_CHAR_PUNCTS = new Set(["++", "--", "=>", "?."]);

const LOADING_LOCATOR_WAIT_PATTERN =
  /\b(?:getByText|getByTestId|locator)\(\s*[^);]*(?:读取中|\bloading\b)[^);]*\)[^;]*?(?:\.waitFor\s*\(|\.toBeVisible\s*\()/giu;
const CLEAR_LOADING_PATTERN =
  /\b\w+\.open\s*\(|\bresolve\w*\s*\(|\bwaitFor(?:Files|Response)\s*\(|\bexpectStillSends\s*\(|\bwith[A-Z]\w*Board\s*\(|\.waitFor\s*\(\s*\{[^}]*\bstate\s*:\s*["'](?:hidden|detached)["'][^}]*\}\s*\)|\.toBeHidden\s*\(/gu;
const CALLS_NAME_PATTERN = /^[A-Za-z0-9_]*Calls$/u;

type TokenKind = "comment" | "string" | "template" | "regex" | "ident" | "number" | "punct";
interface Span { readonly start: number; readonly end: number; }
interface Token extends Span { readonly kind: TokenKind; readonly text: string; }
interface PreparedSource { readonly code: string; readonly tokens: readonly Token[]; readonly literalSpans: readonly Span[]; }
interface ScanEvent { readonly index: number; readonly kind: "reset" | "loading" | "async-wait" | "clear" | "sync-calls"; readonly snippet: string; }
interface GuardViolation { readonly file: string; readonly line: number; readonly loadingLine: number; readonly snippet: string; }

const lineNumberAt = (text: string, index: number): number => text.slice(0, index).split("\n").length;
const isInsideAnySpan = (index: number, spans: readonly Span[]): boolean => spans.some((s) => index >= s.start && index < s.end);
const makeToken = (src: string, kind: TokenKind, start: number, end: number): Token => ({ kind, start, end, text: src.slice(start, end) });
const isVisibleWaitForArgs = (args: string): boolean =>
  args.length === 0 || /\bstate\s*:\s*["']visible["']/u.test(args) || (!/\bstate\s*:/u.test(args) && args.startsWith("{"));

function collectE2eTestFiles(dir: string): readonly string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) return collectE2eTestFiles(fullPath);
      return entry.isFile() && entry.name.endsWith(".e2e.test.ts") ? [fullPath] : [];
    })
    .sort();
}

function canStartRegex(prev: Token | undefined): boolean {
  if (prev === undefined) return true;
  if (prev.kind === "ident") return REGEX_PREFIX_KEYWORDS.has(prev.text);
  if (prev.kind === "punct") return !NO_REGEX_AFTER_PUNCT.has(prev.text);
  return prev.kind === "template" && prev.text.endsWith("${");
}

function scanWhile(src: string, start: number, kind: TokenKind, pattern: RegExp): Token {
  let end = start + 1;
  while (end < src.length && pattern.test(src.charAt(end))) end += 1;
  return makeToken(src, kind, start, end);
}

function scanQuoted(src: string, start: number): number {
  const quote = src.charAt(start);
  for (let i = start + 1; i < src.length; i += 1) {
    if (src.charAt(i) === "\\") { i += 1; continue; }
    if (src.charAt(i) === quote) return i + 1;
  }
  return src.length;
}

function scanRegexLiteral(src: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  for (; i < src.length; i += 1) {
    const ch = src.charAt(i);
    if (ch === "\\") { i += 1; continue; }
    if (ch === "\n") return i;
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) { i += 1; break; }
  }
  while (i < src.length && /[a-z]/iu.test(src.charAt(i))) i += 1;
  return Math.min(i, src.length);
}

function scanTemplateChunk(src: string, start: number): { readonly end: number; readonly opensExpr: boolean } {
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src.charAt(i);
    if (ch === "\\") { i += 1; continue; }
    if (ch === "`") return { end: i + 1, opensExpr: false };
    if (ch === "$" && src.charAt(i + 1) === "{") return { end: i + 2, opensExpr: true };
  }
  return { end: src.length, opensExpr: false };
}

function scanSlashToken(src: string, i: number, prevCode: Token | undefined): Token {
  const next = src.charAt(i + 1);
  if (next === "/") return makeToken(src, "comment", i, src.indexOf("\n", i + 2) === -1 ? src.length : src.indexOf("\n", i + 2));
  if (next === "*") return makeToken(src, "comment", i, src.indexOf("*/", i + 2) === -1 ? src.length : src.indexOf("*/", i + 2) + 2);
  return canStartRegex(prevCode) ? makeToken(src, "regex", i, scanRegexLiteral(src, i)) : makeToken(src, "punct", i, i + 1);
}

function scanNextToken(src: string, i: number, prevCode: Token | undefined, templateDepths: number[]): Token {
  const ch = src.charAt(i);
  if (ch === "/") return scanSlashToken(src, i, prevCode);
  if (ch === "\"" || ch === "'") return makeToken(src, "string", i, scanQuoted(src, i));
  if (ch === "`" || (ch === "}" && templateDepths.at(-1) === 0)) {
    if (ch === "}") templateDepths.pop();
    const chunk = scanTemplateChunk(src, i);
    if (chunk.opensExpr) templateDepths.push(0);
    return makeToken(src, "template", i, chunk.end);
  }
  if (ch === "{" && templateDepths.length > 0) templateDepths[templateDepths.length - 1] = (templateDepths.at(-1) ?? 0) + 1;
  if (ch === "}" && templateDepths.length > 0) templateDepths[templateDepths.length - 1] = (templateDepths.at(-1) ?? 0) - 1;
  if (/[A-Za-z_$]/u.test(ch)) return scanWhile(src, i, "ident", /[\w$]/u);
  if (/\d/u.test(ch)) return scanWhile(src, i, "number", /[\w.]/u);
  return makeToken(src, "punct", i, TWO_CHAR_PUNCTS.has(src.slice(i, i + 2)) ? i + 2 : i + 1);
}

function tokenize(src: string): readonly Token[] {
  const tokens: Token[] = [];
  const templateDepths: number[] = [];
  let prevCode: Token | undefined = undefined;
  for (let i = 0; i < src.length; ) {
    if (/\s/u.test(src.charAt(i))) { i += 1; continue; }
    const token = scanNextToken(src, i, prevCode, templateDepths);
    tokens.push(token);
    if (token.kind !== "comment") prevCode = token;
    i = token.end;
  }
  return tokens;
}

function prepareSource(source: string): PreparedSource {
  const allTokens = tokenize(source);
  let code = "";
  let pos = 0;
  for (const t of allTokens) {
    if (t.kind !== "comment") continue;
    code += source.slice(pos, t.start) + t.text.replace(/[^\n]/gu, " ");
    pos = t.end;
  }
  const tokens = allTokens.filter((t) => t.kind !== "comment");
  return { code: code + source.slice(pos), tokens, literalSpans: tokens.filter((t) => t.kind === "string" || t.kind === "template" || t.kind === "regex") };
}

function findClosingParenEnd(tokens: readonly Token[], openParenIndex: number, fallbackEnd: number): number {
  let depth = 0;
  for (const token of tokens) {
    if (token.start < openParenIndex || token.kind !== "punct") continue;
    if (token.text === "(") depth += 1;
    else if (token.text === ")") {
      depth -= 1;
      if (depth === 0) return token.end;
    }
  }
  return fallbackEnd;
}

const spanCallsFunction = (tokens: readonly Token[], span: Span, matchesName: (name: string) => boolean): boolean =>
  tokens.some((cur, i) => cur.start >= span.start && cur.end <= span.end && cur.kind === "ident" && matchesName(cur.text) && tokens[i + 1]?.text === "(");

const findTestBlockStarts = (tokens: readonly Token[]): readonly { readonly start: number; readonly openParen: number }[] =>
  tokens.flatMap((cur, i) => {
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const isTest = cur.kind === "ident" && (cur.text === "it" || cur.text === "test") && prev?.text !== "." && prev?.text !== "?." && next?.text === "(";
    return isTest ? [{ start: cur.start, openParen: next.start }] : [];
  });

function collectLoadingSpans(prepared: PreparedSource): readonly Span[] {
  const spans: Span[] = [];
  for (const match of prepared.code.matchAll(LOADING_LOCATOR_WAIT_PATTERN)) {
    const start = match.index;
    if (isInsideAnySpan(start, prepared.literalSpans)) continue;
    const openParen = start + match[0].length - 1;
    const end = findClosingParenEnd(prepared.tokens, openParen, prepared.code.length);
    const isToBeVisible = match[0].toLowerCase().includes(".tobevisible") && !/\.not\s*\.tobevisible/iu.test(match[0]);
    if (isToBeVisible || (!match[0].toLowerCase().includes(".tobevisible") && isVisibleWaitForArgs(prepared.code.slice(openParen + 1, end - 1).trim()))) {
      spans.push({ start, end });
    }
  }
  return spans;
}

function collectAsyncWaitCalls(tokens: readonly Token[], codeLength: number): { readonly awaited: readonly Span[]; readonly unawaited: readonly Span[] } {
  const awaited: Span[] = [];
  const unawaited: Span[] = [];
  for (let i = 0; i + 3 < tokens.length; i += 1) {
    const [a, b, c, d] = [tokens[i], tokens[i + 1], tokens[i + 2], tokens[i + 3]];
    if (a?.kind !== "ident" || b?.text !== "." || c?.kind !== "ident" || d?.text !== "(") continue;
    if (!((a.text === "expect" && c.text === "poll") || (a.text === "vi" && c.text === "waitFor"))) continue;
    const prev = tokens[i - 1];
    const hasAwait = prev?.kind === "ident" && prev.text === "await";
    (hasAwait ? awaited : unawaited).push({ start: hasAwait ? prev.start : a.start, end: findClosingParenEnd(tokens, d.start, codeLength) });
  }
  return { awaited, unawaited };
}

function syncExpectOpenParen(tokens: readonly Token[], i: number): number {
  const [a, b] = [tokens[i], tokens[i + 1]];
  if (a?.kind !== "ident" || a.text !== "expect" || b === undefined) return -1;
  if (b.text === "(") return b.start;
  return b.text === "." && tokens[i + 2]?.text === "soft" && tokens[i + 3]?.text === "(" ? (tokens[i + 3]?.start ?? -1) : -1;
}

function collectSyncCallEvents(prepared: PreparedSource, awaited: readonly Span[], unawaited: readonly Span[]): readonly ScanEvent[] {
  const events: ScanEvent[] = [];
  const pushIfCalls = (span: Span): void => {
    if (!spanCallsFunction(prepared.tokens, span, (name) => CALLS_NAME_PATTERN.test(name))) return;
    events.push({ index: span.start, kind: "sync-calls", snippet: prepared.code.slice(span.start, span.end).replace(/\s+/gu, " ").trim() });
  };
  for (const span of unawaited) pushIfCalls(span);
  for (let i = 0; i < prepared.tokens.length; i += 1) {
    const start = prepared.tokens[i]?.start ?? -1;
    const openParen = syncExpectOpenParen(prepared.tokens, i);
    if (openParen < 0 || isInsideAnySpan(start, awaited) || isInsideAnySpan(start, unawaited)) continue;
    pushIfCalls({ start, end: findClosingParenEnd(prepared.tokens, openParen, prepared.code.length) });
  }
  return events;
}

function collectEvents(prepared: PreparedSource): readonly ScanEvent[] {
  const loadingSpans = collectLoadingSpans(prepared);
  const { awaited, unawaited } = collectAsyncWaitCalls(prepared.tokens, prepared.code.length);
  const events: ScanEvent[] = [
    ...findTestBlockStarts(prepared.tokens).map((b): ScanEvent => ({ index: b.start, kind: "reset", snippet: "" })),
    ...loadingSpans.map((s): ScanEvent => ({ index: s.start, kind: "loading", snippet: "" })),
    ...awaited.filter((s) => spanCallsFunction(prepared.tokens, s, (name) => CALLS_NAME_PATTERN.test(name))).map((s): ScanEvent => ({ index: s.start, kind: "async-wait", snippet: "" })),
    ...collectSyncCallEvents(prepared, awaited, unawaited),
  ];
  for (const match of prepared.code.matchAll(CLEAR_LOADING_PATTERN)) {
    const start = match.index;
    if (!isInsideAnySpan(start, prepared.literalSpans) && !isInsideAnySpan(start, loadingSpans) && !isInsideAnySpan(start, awaited)) {
      events.push({ index: start, kind: "clear", snippet: "" });
    }
  }
  return events.sort((left, right) => left.index - right.index);
}

function scanLoadingSyncCalls(file: string, source: string): readonly GuardViolation[] {
  const prepared = prepareSource(source);
  const violations: GuardViolation[] = [];
  let pendingLoadingLine: number | null = null;
  for (const event of collectEvents(prepared)) {
    if (event.kind === "loading") pendingLoadingLine = lineNumberAt(prepared.code, event.index);
    else if (event.kind === "sync-calls" && pendingLoadingLine !== null) {
      violations.push({ file, line: lineNumberAt(prepared.code, event.index), loadingLine: pendingLoadingLine, snippet: event.snippet });
    } else if (event.kind !== "sync-calls") pendingLoadingLine = null;
  }
  return violations;
}

const formatViolations = (violations: readonly GuardViolation[]): string =>
  violations.map((v) => `${v.file}:${String(v.line)}（第 ${String(v.loadingLine)} 行等待读取中可见后同步断言 ${v.snippet}；请改为 await expect.poll(...) 或 await vi.waitFor(...)）`).join("\n");

function extractNamedTestBody(source: string, titleFragment: string): string {
  const prepared = prepareSource(source);
  for (const block of findTestBlockStarts(prepared.tokens)) {
    const closeEnd = findClosingParenEnd(prepared.tokens, block.openParen, prepared.code.length);
    if (prepared.code.slice(block.openParen, Math.min(closeEnd, block.openParen + 120)).includes(titleFragment)) return prepared.code.slice(block.start, closeEnd);
  }
  return "";
}

const findFirstGateOpenIndex = (tokens: readonly Token[], afterIndex: number): number =>
  tokens.find((a, i) => a.start >= afterIndex && a.kind === "ident" && tokens[i + 1]?.text === "." && tokens[i + 2]?.kind === "ident" && tokens[i + 2]?.text === "open" && tokens[i + 3]?.text === "(")?.start ?? -1;

function checkLoadingBodyWaitsForRequest(fileName: string, source: string, callsName: string): string | null {
  const body = extractNamedTestBody(source, "验收 5 读取中");
  if (body.length === 0) return `${fileName} 中缺少「验收 5 读取中」测试块`;
  const prepared = prepareSource(body);
  const firstLoadingEnd = collectLoadingSpans(prepared)[0]?.end ?? -1;
  if (firstLoadingEnd < 0) return `${fileName} 中「验收 5 读取中」缺少等待读取中可见的语句`;
  const openIndex = findFirstGateOpenIndex(prepared.tokens, firstLoadingEnd);
  if (openIndex <= firstLoadingEnd) return `${fileName} 中应在等待读取中可见后放行 gate（<ident>.open(...)）`;
  const hasAwaitedCall = collectAsyncWaitCalls(prepared.tokens, prepared.code.length).awaited.some(
    (span) => span.start >= firstLoadingEnd && span.end <= openIndex && spanCallsFunction(prepared.tokens, span, (name) => name === callsName),
  );
  if (!hasAwaitedCall) return `${fileName} 的「验收 5 读取中」应在等待读取中可见后、放行 gate 前存在 await expect.poll/vi.waitFor 直接调用 ${callsName}()`;
  const violations = scanLoadingSyncCalls(fileName, body);
  return violations.length > 0 ? formatViolations(violations) : null;
}

it("#630 标准 1：apps/server/src 下全部 e2e 测试不存在「等待读取中可见后同步断言 *Calls()」竞态", () => {
  const files = collectE2eTestFiles(SERVER_SRC_DIR);
  expect(files.length, "应扫描到 apps/server/src 下的 e2e 测试文件").toBeGreaterThan(0);
  const violations = files.flatMap((filePath) => scanLoadingSyncCalls(relative(SERVER_SRC_DIR, filePath), readFileSync(filePath, "utf8")));
  expect(violations, `发现「等待读取中可见后同步断言 *Calls()」竞态：\n${formatViolations(violations)}`).toEqual([]);
});

it("#630 标准 2：文件清单与斜杠命令「验收 5 读取中」用例均改用异步等待请求到达后再放行 gate", () => {
  const checkFile = (file: string, callsName: string): string | null => checkLoadingBodyWaitsForRequest(file, readFileSync(join(SERVER_SRC_DIR, file), "utf8"), callsName);
  const issues = [
    checkFile("board-composer-file-picker.states.e2e.test.ts", "filesCalls"),
    checkFile("board-composer-slash-picker.states.e2e.test.ts", "listCalls"),
  ].filter((item): item is string => item !== null);
  expect(issues, issues.join("\n")).toEqual([]);
});

it("#630 标准 3：守卫词法、边界与异步等待正反例验证", () => {
  const wrap = (lines: readonly string[]): string => ['it("验收 5 读取中", async () => {', ...lines, "});"].join("\n");
  const badCases: readonly { readonly name: string; readonly code: string; readonly lines: readonly number[] }[] = [
    { name: "sync-files", code: wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', "expect(board.filesCalls().length).toBeGreaterThanOrEqual(1);", 'held.open("pass");']), lines: [3] },
    { name: "sync-list", code: wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', "expect(board.listCalls().length).toBeGreaterThanOrEqual(1);", "first.open({ commands: [] });"]), lines: [3] },
    { name: "en-loading", code: wrap(['await page.getByText("Loading...").first().waitFor({ state: "visible" });', "expect(board.filesCalls().length).toBe(1);"]), lines: [3] },
    { name: "other-visible-waitfor", code: wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', 'await commandList(page).waitFor({ state: "visible" });', "expect(board.filesCalls().length).toBe(1);"]), lines: [4] },
    { name: "member-regex-test", code: wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', "const matched = re.test(str);", "expect(board.filesCalls().length).toBe(1);"]), lines: [4] },
    { name: "default-waitfor", code: wrap(['await page.getByText("读取中").first().waitFor();', "expect(board.filesCalls().length).toBe(1);"]), lines: [3] },
    { name: "timeout-only-waitfor", code: wrap(['await page.getByText("读取中").first().waitFor({ timeout: 5_000 });', "expect(board.filesCalls().length).toBe(1);"]), lines: [3] },
    { name: "reordered-visible-waitfor", code: wrap(['await page.getByText("读取中").first().waitFor({ timeout: 5_000, state: "visible" });', "expect(board.filesCalls().length).toBe(1);"]), lines: [3] },
    { name: "regex-quote-and-slashes", code: ['const r1 = /timeout[^"]*hello/iu;', "/** comment */", 'const r2 = /[//"\']/u;', wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', "expect(board.filesCalls().length).toBe(1);"])].join("\n"), lines: [6] },
    { name: "missing-await-poll", code: wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', "expect.poll(() => board.filesCalls().length).toBeGreaterThanOrEqual(1);", 'gateRef.open("pass");']), lines: [3] },
    { name: "unrelated-poll-then-sync", code: wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', 'await expect.poll(() => page.title()).toBe("看板");', "expect(board.filesCalls().length).toBe(1);", 'gateRef.open("pass");']), lines: [4] },
  ];
  for (const item of badCases) expect(scanLoadingSyncCalls(`${item.name}.e2e.test.ts`, item.code).map((v) => v.line), item.name).toEqual(item.lines);
  expect(checkLoadingBodyWaitsForRequest("missing-await.e2e.test.ts", badCases[9]?.code ?? "", "filesCalls")).not.toBeNull();
  expect(checkLoadingBodyWaitsForRequest("unrelated-poll.e2e.test.ts", badCases[10]?.code ?? "", "filesCalls")).not.toBeNull();

  const goodCases: readonly string[] = [
    wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', "await expect.poll(() => board.filesCalls().length, { timeout: 3_000 }).toBeGreaterThanOrEqual(1);", 'customGate.open("pass");']),
    wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', "await vi.waitFor(() => { expect(board.listCalls().length).toBeGreaterThanOrEqual(1); });", "customGate.open({ commands: [] });"]),
    wrap(['await page.getByText("读取中").first().waitFor({ state: "visible" });', 'await page.getByText("读取中").first().waitFor({ state: "hidden" });', "expect(board.filesCalls().length).toBeGreaterThanOrEqual(1);"]),
    wrap(['await page.getByText(message).first().waitFor({ state: "visible" });', "expect(board.filesCalls().filter((c) => c.refresh)).toEqual([]);", '// await page.getByText("读取中").first().waitFor({ state: "visible" });', "// expect(board.filesCalls().length).toBeGreaterThanOrEqual(1);"]),
  ];
  for (const code of goodCases) expect(scanLoadingSyncCalls("good.e2e.test.ts", code)).toEqual([]);
  expect(checkLoadingBodyWaitsForRequest("good-custom-gate.e2e.test.ts", goodCases[0] ?? "", "filesCalls")).toBeNull();
  expect(checkLoadingBodyWaitsForRequest("good-vi-waitfor.e2e.test.ts", goodCases[1] ?? "", "listCalls")).toBeNull();
});
