import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

// #630 验收测试：防止 e2e 测试在等待「读取中」可见后立刻同步断言 *Calls() 调用次数，
// 避免 UI 先渲染读取中、请求稍后经异步链路到达测试桩时引发偶发失败。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const FILE_PICKER_STATES_FILE = "board-composer-file-picker.states.e2e.test.ts";
const SLASH_PICKER_STATES_FILE = "board-composer-slash-picker.states.e2e.test.ts";

const TOKEN_OR_COMMENT_PATTERN =
  /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu;
const LOADING_VISIBLE_PATTERN =
  /\b(?:getByText|getByTestId|locator)\(\s*[^);]*(?:读取中|\bloading\b)[^);]*\)[^;]*?(?:\.waitFor\(\s*\{\s*state\s*:\s*["']visible["'][^}]*\}\s*\)|\.toBeVisible\s*\()/giu;
const ASYNC_WAIT_PATTERN = /\b(?:expect\.poll|vi\.waitFor)\s*\(/gu;
const SYNC_EXPECT_PATTERN = /\bexpect(?:\.soft)?\s*\(/gu;
const TEST_BLOCK_PATTERN = /\b(?:it|test)\s*\(/gu;
const CLEAR_LOADING_PATTERN =
  /\b\w+\.open\s*\(|\bresolve\w*\s*\(|\bwaitFor(?:Files|Response)\s*\(|\bexpectStillSends\s*\(|\bwith[A-Z]\w*Board\s*\(|\.waitFor\s*\(/gu;
const CALLS_INVOCATION_PATTERN = /\b[A-Za-z0-9_]*Calls\s*\(/u;

interface Span {
  readonly start: number;
  readonly end: number;
}

interface ScanEvent {
  readonly index: number;
  readonly kind: "reset" | "loading" | "async-wait" | "clear" | "sync-calls";
  readonly snippet: string;
}

interface GuardViolation {
  readonly file: string;
  readonly line: number;
  readonly loadingLine: number;
  readonly snippet: string;
}

function collectE2eTestFiles(dir: string): readonly string[] {
  const results: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectE2eTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".e2e.test.ts")) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function stripCommentsPreserveLines(source: string): string {
  return source.replace(TOKEN_OR_COMMENT_PATTERN, (match) => {
    if (match.startsWith("//")) return "";
    if (match.startsWith("/*")) return match.replace(/[^\n]/gu, " ");
    return match;
  });
}

function skipQuotedLiteral(text: string, start: number): number {
  const quote = text.charAt(start);
  let cursor = start + 1;
  while (cursor < text.length) {
    const ch = text.charAt(cursor);
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === quote) return cursor;
    cursor += 1;
  }
  return text.length - 1;
}

function findClosingParen(text: string, openParenIndex: number): number {
  let depth = 0;
  for (let cursor = openParenIndex; cursor < text.length; cursor += 1) {
    const ch = text.charAt(cursor);
    if (ch === "\"" || ch === "'" || ch === "`") {
      cursor = skipQuotedLiteral(text, cursor);
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }
  return text.length;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function isInsideAnySpan(index: number, spans: readonly Span[]): boolean {
  return spans.some((span) => index >= span.start && index <= span.end);
}

function collectCallSpans(code: string, pattern: RegExp): readonly Span[] {
  const spans: Span[] = [];
  for (const match of code.matchAll(pattern)) {
    const start = match.index;
    const openParen = start + match[0].length - 1;
    spans.push({ start, end: findClosingParen(code, openParen) });
  }
  return spans;
}

function collectLoadingSpans(code: string): readonly Span[] {
  const spans: Span[] = [];
  for (const match of code.matchAll(LOADING_VISIBLE_PATTERN)) {
    const start = match.index;
    spans.push({ start, end: start + match[0].length });
  }
  return spans;
}

function collectSyncCallEvents(code: string, asyncWaitSpans: readonly Span[]): readonly ScanEvent[] {
  const events: ScanEvent[] = [];
  for (const match of code.matchAll(SYNC_EXPECT_PATTERN)) {
    const start = match.index;
    if (isInsideAnySpan(start, asyncWaitSpans)) continue;
    const openParen = start + match[0].length - 1;
    const end = findClosingParen(code, openParen);
    const callText = code.slice(start, end + 1);
    if (CALLS_INVOCATION_PATTERN.test(callText)) {
      events.push({ index: start, kind: "sync-calls", snippet: callText.replace(/\s+/gu, " ").trim() });
    }
  }
  return events;
}

function collectEvents(code: string): readonly ScanEvent[] {
  const loadingSpans = collectLoadingSpans(code);
  const asyncWaitSpans = collectCallSpans(code, ASYNC_WAIT_PATTERN);
  const events: ScanEvent[] = [];

  for (const match of code.matchAll(TEST_BLOCK_PATTERN)) {
    events.push({ index: match.index, kind: "reset", snippet: "" });
  }
  for (const span of loadingSpans) {
    events.push({ index: span.start, kind: "loading", snippet: "" });
  }
  for (const span of asyncWaitSpans) {
    if (CALLS_INVOCATION_PATTERN.test(code.slice(span.start, span.end + 1))) {
      events.push({ index: span.start, kind: "async-wait", snippet: "" });
    }
  }
  for (const match of code.matchAll(CLEAR_LOADING_PATTERN)) {
    const start = match.index;
    if (!isInsideAnySpan(start, loadingSpans) && !isInsideAnySpan(start, asyncWaitSpans)) {
      events.push({ index: start, kind: "clear", snippet: "" });
    }
  }
  events.push(...collectSyncCallEvents(code, asyncWaitSpans));
  return events.sort((left, right) => left.index - right.index);
}

function scanLoadingSyncCalls(file: string, source: string): readonly GuardViolation[] {
  const code = stripCommentsPreserveLines(source);
  const events = collectEvents(code);
  const violations: GuardViolation[] = [];
  let pendingLoadingLine: number | null = null;

  for (const event of events) {
    if (event.kind === "loading") {
      pendingLoadingLine = lineNumberAt(code, event.index);
    } else if (event.kind === "sync-calls") {
      if (pendingLoadingLine !== null) {
        violations.push({
          file,
          line: lineNumberAt(code, event.index),
          loadingLine: pendingLoadingLine,
          snippet: event.snippet,
        });
      }
    } else {
      pendingLoadingLine = null;
    }
  }
  return violations;
}

function formatViolations(violations: readonly GuardViolation[]): string {
  return violations
    .map(
      (v) =>
        `${v.file}:${String(v.line)}（第 ${String(v.loadingLine)} 行等待读取中可见后同步断言 ${v.snippet}；请改为 await expect.poll(...) 或 await vi.waitFor(...) 等待请求到达）`,
    )
    .join("\n");
}

function extractNamedTestBody(source: string, titleFragment: string): string {
  const code = stripCommentsPreserveLines(source);
  for (const match of code.matchAll(TEST_BLOCK_PATTERN)) {
    const openParen = match.index + match[0].length - 1;
    const closeParen = findClosingParen(code, openParen);
    const header = code.slice(openParen, Math.min(closeParen, openParen + 120));
    if (header.includes(titleFragment)) return code.slice(match.index, closeParen + 1);
  }
  return "";
}

function checkLoadingTestWaitsForRequest(fileName: string, callsName: string, gateOpenPrefix: string): string | null {
  const source = readFileSync(join(SERVER_SRC_DIR, fileName), "utf8");
  const body = extractNamedTestBody(source, "验收 5 读取中");
  if (body.length === 0) return `${fileName} 中缺少「验收 5 读取中」测试块`;

  const loadingSpans = collectLoadingSpans(body);
  const firstLoadingEnd = loadingSpans[0]?.end ?? -1;
  if (firstLoadingEnd < 0) return `${fileName} 中「验收 5 读取中」缺少等待读取中可见的语句`;

  const openIndex = body.indexOf(gateOpenPrefix, firstLoadingEnd);
  if (openIndex <= firstLoadingEnd) return `${fileName} 中应在等待读取中可见后放行 ${gateOpenPrefix}`;

  const between = body.slice(firstLoadingEnd, openIndex);
  const asyncWaitPattern = new RegExp(`(?:expect\\.poll|vi\\.waitFor)\\([\\s\\S]*?\\b${callsName}\\s*\\(`, "u");
  if (!asyncWaitPattern.test(between)) {
    return `${fileName} 的「验收 5 读取中」应在 waitFor({ state: "visible" }) 后、放行 ${gateOpenPrefix} 前改用 expect.poll 或 vi.waitFor 等待 ${callsName}() 到达`;
  }

  const violations = scanLoadingSyncCalls(fileName, body);
  return violations.length > 0 ? formatViolations(violations) : null;
}

it("#630 标准 1：仓库全部 e2e 测试不存在「等待读取中可见后同步断言 *Calls()」竞态", () => {
  const files = collectE2eTestFiles(SERVER_SRC_DIR);
  expect(files.length, "应扫描到 apps/server/src 下的 e2e 测试文件").toBeGreaterThan(0);

  const violations = files.flatMap((filePath) => {
    const rel = relative(SERVER_SRC_DIR, filePath);
    return scanLoadingSyncCalls(rel, readFileSync(filePath, "utf8"));
  });

  expect(
    violations,
    `发现「等待读取中可见后同步断言 *Calls()」竞态，请改为 await expect.poll(...) 等待请求到达：\n${formatViolations(violations)}`,
  ).toEqual([]);
});

it("#630 标准 2：文件清单与斜杠命令「验收 5 读取中」用例均改用异步等待请求到达后再放行 gate", () => {
  const issues = [
    checkLoadingTestWaitsForRequest(FILE_PICKER_STATES_FILE, "filesCalls", "held.open("),
    checkLoadingTestWaitsForRequest(SLASH_PICKER_STATES_FILE, "listCalls", "first.open("),
  ].filter((item): item is string => item !== null);

  expect(issues, issues.join("\n")).toEqual([]);
});

it("#630 标准 3：同类写法守卫正反例验证（检出同步竞态，放行异步等待与非读取中场景）", () => {
  const badFilePickerSample = [
    'it("读取中同步断言 filesCalls", async () => {',
    '  await page.getByText("读取中").first().waitFor({ state: "visible" });',
    "  expect(board.filesCalls().length).toBeGreaterThanOrEqual(1);",
    '  held.open("pass");',
    "});",
  ].join("\n");
  const badSlashPickerSample = [
    'it("读取中同步断言 listCalls", async () => {',
    '  await page.getByText("读取中").first().waitFor({ state: "visible" });',
    "  expect(board.listCalls().length).toBeGreaterThanOrEqual(1);",
    "  first.open({ commands: [] });",
    "});",
  ].join("\n");
  const badEnglishLoadingSample = [
    'it("loading 同步断言", async () => {',
    '  await page.getByText("Loading...").first().waitFor({ state: "visible" });',
    "  expect(board.filesCalls().length).toBe(1);",
    "});",
  ].join("\n");

  const goodPollSample = [
    'it("读取中后用 expect.poll 等待请求", async () => {',
    '  await page.getByText("读取中").first().waitFor({ state: "visible" });',
    "  await expect.poll(() => board.filesCalls().length, { timeout: 3_000 }).toBeGreaterThanOrEqual(1);",
    '  held.open("pass");',
    "});",
  ].join("\n");
  const goodViWaitForSample = [
    'it("读取中后用 vi.waitFor 等待请求", async () => {',
    '  await page.getByText("读取中").first().waitFor({ state: "visible" });',
    "  await vi.waitFor(() => { expect(board.listCalls().length).toBeGreaterThanOrEqual(1); });",
    "  first.open({ commands: [] });",
    "});",
  ].join("\n");
  const goodErrorOrListSample = [
    'it("等待出错文案或文件列表后再同步断言", async () => {',
    '  await page.getByText(message).first().waitFor({ state: "visible" });',
    "  expect(board.filesCalls().filter((c) => c.refresh)).toEqual([]);",
    '  // await page.getByText("读取中").first().waitFor({ state: "visible" });',
    "  // expect(board.filesCalls().length).toBeGreaterThanOrEqual(1);",
    "});",
  ].join("\n");

  expect(scanLoadingSyncCalls("bad-file.e2e.test.ts", badFilePickerSample).map((v) => v.line)).toEqual([3]);
  expect(scanLoadingSyncCalls("bad-slash.e2e.test.ts", badSlashPickerSample).map((v) => v.line)).toEqual([3]);
  expect(scanLoadingSyncCalls("bad-en.e2e.test.ts", badEnglishLoadingSample).map((v) => v.line)).toEqual([3]);

  expect(scanLoadingSyncCalls("good-poll.e2e.test.ts", goodPollSample)).toEqual([]);
  expect(scanLoadingSyncCalls("good-waitfor.e2e.test.ts", goodViWaitForSample)).toEqual([]);
  expect(scanLoadingSyncCalls("good-error.e2e.test.ts", goodErrorOrListSample)).toEqual([]);
});
