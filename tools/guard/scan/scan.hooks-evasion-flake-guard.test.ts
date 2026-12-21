// #1003 偶发超时的静态回归守卫：只读 scan.hooks-evasion-and-paths.e2e.test.ts 与 vitest.config.ts，不起子进程。
// 根因：原文件把 25 次完整钩子/扫描子进程调用塞进 4 条 it（其中第 3 条串行 11 次、第 1 条串行 6 次），
// 在 CI / 本机高负载下逼近或突破 20s 单条超时；且每条 it 经 beforeEach 重复建仓库。
// AC-1：每条 it / it.each 最多 1 次钩子调用，且不在用例体循环内串行跑钩子；夹具用 beforeAll + afterEach(reset) 复用。
// AC-2：原文件所有防泄露样本、路径规则、环境变量替换、空私人词配置与 stderr 断言 100% 保留、零放松。
// AC-3：不放宽 testTimeout，不开 retry，不跳过或独跑用例。
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const TARGET_SOURCE = readFileSync(
  new URL("./scan.hooks-evasion-and-paths.e2e.test.ts", import.meta.url),
  "utf8",
);
const VITEST_CONFIG = readFileSync(
  new URL("../../../vitest.config.ts", import.meta.url),
  "utf8",
);

const MAX_HOOK_CALLS_PER_TEST = 1;
const ORIGINAL_E2E_TEST_TIMEOUT_MS = 20_000;
const HOOK_CALL_RE = /\b(?:stageAndRunPreCommit|runPreCommit|runPrePush)\s*\(/gu;
const LOOP_START_RE = /\b(?:for|while)\s*\(/gu;

interface ScanState {
  mode: "code" | "template";
  depth: number;
  readonly exprDepths: number[];
}

function blankSpan(chars: string[], from: number, to: number): void {
  for (let i = from; i < to && i < chars.length; i += 1) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

function findQuotedEnd(src: string, start: number): number {
  const quote = src.charAt(start);
  let i = start + 1;
  while (i < src.length && src.charAt(i) !== quote && src.charAt(i) !== "\n") {
    i += src.charAt(i) === "\\" ? 2 : 1;
  }
  return i;
}

function advanceTemplate(src: string, chars: string[], i: number, st: ScanState): number {
  const ch = src.charAt(i);
  if (ch === "\\") {
    blankSpan(chars, i, i + 2);
    return i + 2;
  }
  if (ch === "`") {
    st.mode = "code";
    return i + 1;
  }
  if (ch === "$" && src.charAt(i + 1) === "{") {
    st.exprDepths.push(st.depth);
    st.depth += 1;
    st.mode = "code";
    return i + 2;
  }
  blankSpan(chars, i, i + 1);
  return i + 1;
}

function advanceCode(src: string, chars: string[], i: number, st: ScanState): number {
  const ch = src.charAt(i);
  const pair = src.slice(i, i + 2);
  if (pair === "//") {
    const nl = src.indexOf("\n", i);
    const end = nl === -1 ? src.length : nl;
    blankSpan(chars, i, end);
    return end;
  }
  if (pair === "/*") {
    const close = src.indexOf("*/", i + 2);
    const end = close === -1 ? src.length : close + 2;
    blankSpan(chars, i, end);
    return end;
  }
  if (ch === '"' || ch === "'") {
    const end = findQuotedEnd(src, i);
    blankSpan(chars, i + 1, end);
    return end + 1;
  }
  if (ch === "`") st.mode = "template";
  if (ch === "{") st.depth += 1;
  if (ch === "}") {
    st.depth -= 1;
    if (st.exprDepths.at(-1) === st.depth) {
      st.exprDepths.pop();
      st.mode = "template";
    }
  }
  return i + 1;
}

function maskLiteralsAndComments(src: string): string {
  const chars: string[] = [];
  for (let i = 0; i < src.length; i += 1) chars.push(src.charAt(i));
  const st: ScanState = { mode: "code", depth: 0, exprDepths: [] };
  for (let i = 0; i < src.length; ) {
    i = st.mode === "code" ? advanceCode(src, chars, i, st) : advanceTemplate(src, chars, i, st);
  }
  return chars.join("");
}

function findMatchingDelimiter(masked: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i += 1) {
    const ch = masked.charAt(i);
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface ExtractedTestCase {
  readonly kind: "it" | "it.each";
  readonly line: number;
  readonly maskedCall: string;
}

function extractTopLevelTestCases(src: string): readonly ExtractedTestCase[] {
  const masked = maskLiteralsAndComments(src);
  const cases: ExtractedTestCase[] = [];
  const pattern = /(?:^|\n)it(?:\.each\s*\(|\s*\()/gu;
  for (const match of masked.matchAll(pattern)) {
    const startOffset = match[0].startsWith("\n") ? match.index + 1 : match.index;
    const isEach = masked.slice(startOffset).startsWith("it.each");
    const firstParen = masked.indexOf("(", startOffset);
    const firstClose = findMatchingDelimiter(masked, firstParen, "(", ")");
    if (firstClose === -1) continue;
    let endIdx = firstClose;
    if (isEach) {
      const secondParen = masked.indexOf("(", firstClose + 1);
      const secondClose = secondParen === -1 ? -1 : findMatchingDelimiter(masked, secondParen, "(", ")");
      if (secondClose === -1) continue;
      endIdx = secondClose;
    }
    const line = src.slice(0, startOffset).split("\n").length;
    cases.push({ kind: isEach ? "it.each" : "it", line, maskedCall: masked.slice(startOffset, endIdx + 1) });
  }
  return cases;
}

function hasLoopCallingHook(maskedCall: string): boolean {
  for (const match of maskedCall.matchAll(LOOP_START_RE)) {
    const parenOpen = maskedCall.indexOf("(", match.index);
    const parenClose = findMatchingDelimiter(maskedCall, parenOpen, "(", ")");
    if (parenClose === -1) continue;
    const braceOpen = maskedCall.indexOf("{", parenClose + 1);
    if (braceOpen === -1) continue;
    const braceClose = findMatchingDelimiter(maskedCall, braceOpen, "{", "}");
    if (braceClose === -1) continue;
    const loopBody = maskedCall.slice(braceOpen, braceClose + 1);
    if (HOOK_CALL_RE.test(loopBody)) {
      HOOK_CALL_RE.lastIndex = 0;
      return true;
    }
    HOOK_CALL_RE.lastIndex = 0;
  }
  return false;
}

function parseNumberLiteral(raw: string | undefined): number {
  return Number((raw ?? "NaN").replaceAll("_", ""));
}

const REQUIRED_SCENARIO_MARKERS: readonly string[] = [
  "++ prefix\\ntoken=${fakeToken}\\n",
  "++ token=${fakeToken}\\n",
  "*.dat binary\\n*.nodiff -diff\\n",
  '"nul.txt"',
  '"utf16.txt"',
  '"utf16le"',
  '"secret.dat"',
  '"secret.nodiff"',
  '"cert.p12"',
  '"nuget.config"',
  "ClearTextPassword",
  '"fake-host-alpha-88.txt"',
  "priv-path-rule",
  '"secret-notes.txt"',
  "|${fakeStripe}|",
  "**${fakeStripe}**",
  "~${fakeStripe}~",
  "https://example.com/${fakeStripe}/path",
  "https://example.com/?k=${fakeStripe}&a=1",
  "k=${fakeStripe}=end",
  '"forged.txt"',
  "\\x1eORCA_MSG_END",
  "runPrePush",
  '"ORCA_BOARD_NODE_BIN"',
  '"ORCA_BOARD_GITLEAKS_BIN"',
  '"ORCA_BOARD_REAL_GIT"',
  '"/bin/true"',
  '"empty-priv.toml"',
  "ORCA_BOARD_PRIVATE_GITLEAKS",
  '"req.sh"',
  '"curl-auth-header"',
  ".not.toContain(fakeBearer)",
  "anchored-secret-path",
  '"config/secret.txt"',
  '"node_modules"',
  "TMPDIR",
  '".gitleaksignore"',
  '"s.txt:github-pat:1\\n"',
  '"github-pat"',
];

it("AC-1：每条 it / it.each 至多调用 1 次钩子扫描且不在用例内循环串行跑钩子", () => {
  const cases = extractTopLevelTestCases(TARGET_SOURCE);
  const violations: string[] = [];
  for (const item of cases) {
    const hookCalls = item.maskedCall.match(HOOK_CALL_RE)?.length ?? 0;
    if (hookCalls > MAX_HOOK_CALLS_PER_TEST) {
      violations.push(`第 ${String(item.line)} 行（${item.kind}）含 ${String(hookCalls)} 次钩子调用，超过上限 ${String(MAX_HOOK_CALLS_PER_TEST)}`);
    }
    if (hasLoopCallingHook(item.maskedCall)) {
      violations.push(`第 ${String(item.line)} 行（${item.kind}）在循环内串行跑钩子，请拆为独立 it / it.each`);
    }
  }
  expect(violations).toEqual([]);
  expect(cases.length, "拆分后用例数应显著多于原 4 条超长 it").toBeGreaterThanOrEqual(10);
});

it("AC-1：测试文件复用单次 beforeAll 夹具并在 afterEach 复原状态，避免每条 it 重复建仓", () => {
  const masked = maskLiteralsAndComments(TARGET_SOURCE);
  expect(masked).toContain("beforeAll(");
  expect(masked).toContain("afterEach(");
  expect(masked).toContain("afterAll(");
  expect(masked).not.toContain("beforeEach(");
  expect(masked).toContain(".reset(");
});

it("AC-2：所有原防泄露样本、规则、环境变量与 stderr 断言一条不少（零放松）", () => {
  const missing = REQUIRED_SCENARIO_MARKERS.filter((marker) => !TARGET_SOURCE.includes(marker));
  expect(missing, "缺失原有防泄露场景或断言").toEqual([]);
});

it("AC-3：不放宽 testTimeout，不开 retry，不跳过或独跑用例", () => {
  const e2eBlock = /name:\s*"e2e"[\s\S]*?testTimeout:\s*([\d_]+)/u.exec(VITEST_CONFIG);
  expect(e2eBlock, "vitest.config.ts 缺少 e2e testTimeout").not.toBeNull();
  expect(parseNumberLiteral(e2eBlock?.[1])).toBeLessThanOrEqual(ORIGINAL_E2E_TEST_TIMEOUT_MS);

  const retries = [...VITEST_CONFIG.matchAll(/\bretry:\s*([\d_]+)/gu)].map((m) =>
    parseNumberLiteral(m[1]),
  );
  expect(retries.length).toBeGreaterThan(0);
  expect(retries.filter((v) => v !== 0)).toEqual([]);
  expect(VITEST_CONFIG).not.toMatch(/\bhookTimeout\b/u);

  const masked = maskLiteralsAndComments(TARGET_SOURCE);
  expect(masked).not.toMatch(/\b(?:it|test|describe|suite)\s*\.\s*(?:skip|only|todo|fails|skipIf|runIf)\b/u);
  expect(masked).not.toMatch(/\bretry\b/u);
  expect(masked).not.toMatch(/\btimeout\b/iu);
  expect(masked).not.toMatch(/\bsetConfig\b/u);
  expect(masked, "it / 钩子末尾不许带超时数字").not.toMatch(/\}\s*,\s*[\d_]+\s*\)/u);
});
