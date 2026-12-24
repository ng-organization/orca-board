/**
 * #1686 验收预写：算分改严。样本全是现造的，对话和缓存都在临时目录。
 */
import { afterAll, describe, expect, it } from "vitest";
import { openOwnerQuoteCacheSession, type OwnerQuoteCheckResult } from "../index.ts";
import { expectedScore, freshText, unitsOf } from "../testing/owner-quote-scoring-test-fixture.ts";
import {
  createTempQuoteWorkspace,
  ownerLine,
  transcriptPath,
  writeTranscript,
} from "../testing/quote-transcripts-test-fixture.ts";

const NOW_MS = Date.parse("2026-12-10T08:00:00.000Z");

const removals: Array<() => void> = [];
afterAll(() => {
  for (const remove of removals) remove();
});

function check(said: readonly string[], sent: string): OwnerQuoteCheckResult {
  const workspace = createTempQuoteWorkspace();
  removals.push(workspace.remove);
  const lines = said.map((text) => ownerLine("claude_code", text, Buffer.byteLength(text) * 2 + 600)).join("");
  writeTranscript(transcriptPath(workspace.root, "claude_code", "session-a"), lines);
  const session = openOwnerQuoteCacheSession({
    roots: workspace.roots,
    cacheDir: workspace.cacheDir,
    excludeFile: workspace.excludeFile,
    nowMs: NOW_MS,
  });
  try {
    return session.checkText(sent);
  } finally {
    session.close();
  }
}

interface Case {
  readonly said: readonly string[];
  readonly sent: string;
  readonly score: number;
}

function sample(said: readonly string[], sent: string): Case {
  return { said, sent, score: unitsOf(sent) };
}

const han = freshText();
const A20 = han(20);
const A100 = han(100);
const P6 = han(6);
const B8 = han(8);
const Q6 = han(6);
const C9 = han(9);
const R6 = han(6);
const [H13, M9, T13] = [han(13), han(9), han(13)];
const EN = "please water the basil and mint before noon on friday";
const MIXED = "周末把 greenhouse 里的 basil 和 mint 分盆再浇一遍 rain water";
const ZH = "这一炉面包先别急着出等我看，颜色够了也先别急着出等我看";

const CASES: ReadonlyArray<readonly [string, Case]> = [
  ["样本 1", sample([A20 + A20], A20)],
  ["样本 2", sample([A20 + A20], A20 + A20)],
  ["样本 3", sample([A100 + A100], A100)],
  ["样本 4", sample([P6 + B8 + P6], P6 + B8 + P6)],
  ["样本 5", sample([`${H13}${Q6}${M9}${Q6}${T13}`], `${H13}${Q6}${M9}${Q6}${T13}`)],
  ["样本 6", sample([`${R6}${C9}`.repeat(20)], `${R6}${C9}`.repeat(20))],
  ["样本 7", sample([`${EN}. ${EN}.`], EN)],
  ["样本 8", sample([`${MIXED}；${MIXED}`], MIXED)],
  ["样本 9", sample([ZH], ZH)],
  ["样本 10", sample([A20, A20], A20)],
];

const CODE = Array.from(Array(17).keys(), (index) => `crate${String(index)};`).join("\n");
const fence = (body: string): string => `\`\`\`ts\n${body}\n\`\`\``;

describe("算分改严：第一组", () => {
  it.each(CASES)("%s", (label, { said, sent, score }) => {
    expect(expectedScore(said, sent), label).toBe(score);
    expect(check(said, sent), label).toMatchObject({ matched: true, mode: "prose", proseScoreUnits: score });
  });

  it("样本 11", () => {
    const said = [fence(`${CODE}\n${CODE}`)];
    const sent = fence(CODE);
    expect(expectedScore(said, sent)).toBe(36);
    expect(check(said, sent)).toMatchObject({ matched: true, mode: "unstripped", unstrippedScoreUnits: 36 });
  });
});

const G = freshText();
const [U1, U2, U3, U4, U5] = [G(10), G(10), G(30), G(30), G(30)];
const U6 = G(6);
const NOTE = "阳台那盆薄荷先别换盆，等新芽长出来再说";

const MORE_CASES: ReadonlyArray<readonly [string, readonly string[], string]> = [
  ["样本 12", [U1 + U3 + U2], U2 + U4 + U1],
  ["样本 13", [U1 + U2], U2 + U1],
  ["样本 14", [U1, U2], U1 + U2],
  ["样本 15", [U1 + U2], U1 + U5 + U2],
  ["样本 16", [`${U3}${U6}${U4}`], Array.from({ length: 50 }, () => U6 + G(8)).join("")],
  ["样本 17", [`${U6}${G(9)}`.repeat(20)], U6 + U5],
  ["样本 18", [NOTE], "薄荷暂时不动，发芽以后再换"],
  ["样本 19", [NOTE], `${NOTE.slice(0, 8)}，其余另说`],
  ["样本 20", [NOTE], "周三下午把院子里的落叶扫一扫"],
  ["样本 21", [EN], "water the herbs some time before the weekend"],
];

describe("算分改严：第二组", () => {
  it.each(MORE_CASES)("%s", (label, said, sent) => {
    const verdict = check(said, sent);
    expect(verdict.matched, label).toBe(false);
    expect(verdict.proseScoreUnits, label).toBe(expectedScore(said, sent));
  });
});
