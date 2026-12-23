// 推送里哪一处带原话：逐处判定、定位到行，报告不回显。
import { createOwnerQuoteMatcher, formatRefToken, type OwnerQuoteCheckResult } from "@orca-board/leak-scan";
import { expect, it } from "vitest";
import { collectGitPushQuoteFindings, findMatchedLineRanges, hasAnyGitAddedQuoteHit } from "./owner-quote-guard.ts";
import { OWNER_QUOTE_PASS_ENV, formatOwnerQuoteGuardFailure } from "./owner-quote-pass.ts";

const QUOTE = "设置页里的通知开关默认要关掉，用户自己打开以后才发邮件，不要一上来就给人发一堆提醒";
const matcher = createOwnerQuoteMatcher();
matcher.addOwnerMessage(QUOTE);
const checkText = (text: string): OwnerQuoteCheckResult => matcher.inspect(text);

function quotePiecesIn(output: string): string[] {
  return [...Array(QUOTE.length - 5).keys()].map((i) => QUOTE.slice(i, i + 6)).filter((piece) => output.includes(piece));
}

it("findMatchedLineRanges 精准定位单行与跨多行折行的原话，干净文件只查一次", () => {
  let cleanCalls = 0;
  const cleanRanges = findMatchedLineRanges(
    [
      { lineNumber: 1, text: "第一行干净文字" },
      { lineNumber: 2, text: "第二行干净文字" },
    ],
    (text) => {
      cleanCalls += 1;
      return checkText(text);
    },
  );
  expect(cleanRanges).toEqual([]);
  expect(cleanCalls).toBe(1);

  const singleHit = findMatchedLineRanges(
    [
      { lineNumber: 2, text: "普通说明" },
      { lineNumber: 4, text: `注意：${QUOTE}。` },
      { lineNumber: 5, text: "收尾" },
    ],
    checkText,
  );
  expect(singleHit).toEqual([{ startLine: 4, endLine: 4 }]);

  // 拆成连续三行折行写入时应定位到连续行区间
  const wrappedHit = findMatchedLineRanges(
    [
      { lineNumber: 1, text: "标题" },
      { lineNumber: 10, text: "设置页里的通知开关默认要关掉，" },
      { lineNumber: 11, text: "用户自己打开以后才发邮件，" },
      { lineNumber: 12, text: "不要一上来就给人发一堆提醒" },
    ],
    checkText,
  );
  expect(wrappedHit).toEqual([{ startLine: 10, endLine: 12 }]);
});

const HEX = "1234567890abcdef1234567890abcdef12345678";
const SHA = { sha: HEX, shortSha: HEX.slice(0, 8) };
const CLEAN_COMMIT = { ...SHA, message: "干净说明", addedPaths: ["docs/clean.md"], files: [{ path: "docs/clean.md", addedLines: [{ lineNumber: 1, text: "干净内容" }] }] };
const CLEAN_TAG = { ...SHA, refToken: "ref-token", tagName: "v1.0.0", message: "干净标签说明" };
const CLEAN_BLOB = { ...SHA, refToken: "ref-token", path: "docs/clean.md", lines: [{ lineNumber: 1, text: "干净内容" }] };
const CLEAN_REF = { kind: "branch" as const, name: "topic", refToken: "ref-token" };
const CLEAN_PUSH: Parameters<typeof collectGitPushQuoteFindings>[0] = { commits: [CLEAN_COMMIT], tags: [CLEAN_TAG], blobs: [CLEAN_BLOB], refs: [CLEAN_REF] };
const HIT_LINES = [{ lineNumber: 6, text: "上一行" }, { lineNumber: 7, text: QUOTE }];
const quotedRef = (kind: "branch" | "tag" | "other"): typeof CLEAN_PUSH => ({ ...CLEAN_PUSH, refs: [CLEAN_REF, { kind, name: QUOTE, refToken: "ref-token" }] });

it.each([
  { place: "提交说明", subjects: { ...CLEAN_PUSH, commits: [{ ...CLEAN_COMMIT, message: QUOTE }] }, finding: /^- 提交 12345678 的提交说明$/u },
  { place: "文件路径", subjects: { ...CLEAN_PUSH, commits: [{ ...CLEAN_COMMIT, addedPaths: ["docs/clean.md", `${QUOTE}/a.md`] }] }, finding: /^- 提交 12345678 的新增或重命名文件路径（.+）$/u },
  { place: "新增行", subjects: { ...CLEAN_PUSH, commits: [{ ...CLEAN_COMMIT, files: [{ path: "docs/a.md", addedLines: HIT_LINES }] }] }, finding: /^- 提交 12345678，文件 docs\/a\.md 第 7 行$/u },
  { place: "分支名", subjects: quotedRef("branch"), finding: /^- 推送的目标分支名（ref-token）$/u },
  { place: "标签名", subjects: quotedRef("tag"), finding: /^- 推送的目标标签名（ref-token）$/u },
  { place: "别的引用名", subjects: quotedRef("other"), finding: /^- 推送的目标引用名（ref-token）$/u },
  { place: "附注标签的标签名", subjects: { ...CLEAN_PUSH, tags: [{ ...CLEAN_TAG, tagName: QUOTE }] }, finding: /^- 附注标签 12345678（ref-token）的标签名$/u },
  { place: "附注标签的说明", subjects: { ...CLEAN_PUSH, tags: [{ ...CLEAN_TAG, message: QUOTE }] }, finding: /^- 附注标签 12345678（ref-token）的说明$/u },
  { place: "对象的文件路径", subjects: { ...CLEAN_PUSH, blobs: [{ ...CLEAN_BLOB, path: `${QUOTE}.md` }] }, finding: /^- 对象 12345678（ref-token）的文件路径（.+）$/u },
  { place: "对象的内容", subjects: { ...CLEAN_PUSH, blobs: [{ ...CLEAN_BLOB, lines: HIT_LINES }] }, finding: /^- 对象 12345678（ref-token），文件 docs\/clean\.md 第 7 行$/u },
])("推送里只有「$place」带原话、别处全干净，也查得到，只报这一处且不回显", ({ subjects, finding }) => {
  expect([hasAnyGitAddedQuoteHit(CLEAN_PUSH, checkText), collectGitPushQuoteFindings(CLEAN_PUSH, checkText)]).toEqual([false, []]);
  expect(hasAnyGitAddedQuoteHit(subjects, checkText)).toBe(true);
  const findings = collectGitPushQuoteFindings(subjects, checkText);
  expect(findings).toEqual([expect.stringMatching(finding)]);
  expect(quotePiecesIn(findings.join("\n"))).toEqual([]);
});

it("文件路径和正文、标签引用和附注标签都带同一句时，标签只报一次，正文那处的路径也不回显", () => {
  const path = `${QUOTE}/README.md`;
  const refToken = formatRefToken(`refs/tags/${QUOTE}`);
  const findings = collectGitPushQuoteFindings(
    {
      commits: [{ ...CLEAN_COMMIT, addedPaths: [path], files: [{ path, addedLines: HIT_LINES }] }],
      refs: [{ kind: "tag", name: QUOTE, refToken }],
      tags: [{ ...CLEAN_TAG, refToken, tagName: QUOTE }],
      blobs: [{ ...CLEAN_BLOB, path, lines: HIT_LINES }],
    },
    checkText,
  );
  expect(findings).toHaveLength(5);
  expect(findings.filter((line) => line.includes("标签"))).toHaveLength(1);
  const report = formatOwnerQuoteGuardFailure({
    summary: "git push",
    actionVerb: "推",
    outcome: { kind: "matched", findings, passCode: "AbCdEf1234567890GhIjKlMnOpQrStUv", invalidPassProvided: false },
  });
  expect(report).toContain(`${OWNER_QUOTE_PASS_ENV}=AbCdEf1234567890GhIjKlMnOpQrStUv`);
  expect(quotePiecesIn(report ?? "")).toEqual([]);
});
