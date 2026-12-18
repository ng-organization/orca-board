// #372 验收预写：放在二进制内容（含 NUL 或非法 UTF-8 字节，或 UTF-16）里的原话，正中间只夹一个
// ※ / U+2000–U+2BFF 区间字符 / 日文假名 / 全角符号（U+FFE0–U+FFEE）/ 零宽字符时，
// extractBinaryQuoteCandidateLines 不得把它切成两段各不足 16 个单位而整段丢掉，且须被 createOwnerQuoteMatcher 命中。
// 标准 1：UTF-8 二进制（夹 NUL、夹非法字节）；标准 2：UTF-16LE/BE 奇偶对齐；
// 标准 3：1MB 随机二进制噪声过滤不退化（用固定种子的伪随机字节，结果可复现、不抖）；
// 标准 4：合法无 NUL 的 UTF-8 保留精确 1-based 行号，emoji 原有行为不变；标准 5：样本全部自编。
// 区间逐码位扫描只取已分配码位（跳过 \p{Cn}），失败时列出前 8 个漏检码位。
import { createCipheriv, randomBytes } from "node:crypto";
import { homedir, hostname } from "node:os";
import { basename } from "node:path";
import { expect, it } from "vitest";
import {
  createOwnerQuoteMatcher,
  extractBinaryQuoteCandidateLines,
  inspectTextWithPostingLookup,
} from "../index.ts";

/** 自编样本：两半各 13 个汉字（各 13 个单位，不足 16），合起来 26 个单位，超过匹配阈值 20。 */
const LEFT_HALF = "周末整理书架顺手把旧杂志按";
const RIGHT_HALF = "年份分好类再整齐放回柜子里";
const MIN_RUN_UNITS = 16;
const ONE_MB = 1024 * 1024;

interface TargetChar {
  readonly target: string;
  readonly cp: number;
}

interface TargetRange {
  readonly range: string;
  readonly from: number;
  readonly to: number;
}

interface Embedding {
  readonly where: string;
  readonly embed: (text: string) => Buffer;
}

const REPRESENTATIVE_TARGETS: readonly TargetChar[] = [
  { target: "※ U+203B", cp: 0x203b },
  { target: "→ U+2192", cp: 0x2192 },
  { target: "★ U+2605", cp: 0x2605 },
  { target: "✅ U+2705", cp: 0x2705 },
  { target: "区间起点 U+2000", cp: 0x2000 },
  { target: "区间终点 U+2BFF", cp: 0x2bff },
  { target: "平假名 あ U+3042", cp: 0x3042 },
  { target: "平假名 の U+306E", cp: 0x306e },
  { target: "片假名 カ U+30AB", cp: 0x30ab },
  { target: "片假名长音 ー U+30FC", cp: 0x30fc },
  { target: "全角 ￥ U+FFE5", cp: 0xffe5 },
  { target: "全角 ￠ U+FFE0", cp: 0xffe0 },
  { target: "全角 ￮ U+FFEE", cp: 0xffee },
  { target: "零宽空格 U+200B", cp: 0x200b },
  { target: "零宽不连字 U+200C", cp: 0x200c },
  { target: "零宽连字 U+200D", cp: 0x200d },
];

const TARGET_RANGES: readonly TargetRange[] = [
  { range: "U+2000–U+2BFF", from: 0x2000, to: 0x2bff },
  { range: "平假名 U+3040–U+309F", from: 0x3040, to: 0x309f },
  { range: "片假名 U+30A0–U+30FF", from: 0x30a0, to: 0x30ff },
  { range: "全角符号 U+FFE0–U+FFEE", from: 0xffe0, to: 0xffee },
];

const NUL_PAD = Buffer.from([0x00, 0x01, 0x02, 0x00]);
const INVALID_UTF8_PAD = Buffer.from([0xff, 0xc0, 0xfe]);

function utf16(text: string, isBe: boolean): Buffer {
  const buf = Buffer.from(text, "utf16le");
  if (isBe) buf.swap16();
  return buf;
}

function wrapUtf16(text: string, isBe: boolean, padBytes: number): Buffer {
  return Buffer.concat([Buffer.alloc(padBytes), utf16(text, isBe), Buffer.alloc(padBytes)]);
}

const UTF8_EMBEDDINGS: readonly Embedding[] = [
  { where: "UTF-8 前后夹 NUL", embed: (t) => Buffer.concat([NUL_PAD, Buffer.from(t, "utf8"), NUL_PAD]) },
  {
    where: "UTF-8 前后夹非法字节且全文无 NUL",
    embed: (t) => Buffer.concat([INVALID_UTF8_PAD, Buffer.from(t, "utf8"), INVALID_UTF8_PAD]),
  },
];

const UTF16_EMBEDDINGS: readonly Embedding[] = [
  { where: "UTF-16LE 偶对齐", embed: (t) => wrapUtf16(t, false, 2) },
  { where: "UTF-16LE 奇对齐", embed: (t) => wrapUtf16(t, false, 3) },
  { where: "UTF-16BE 偶对齐", embed: (t) => wrapUtf16(t, true, 2) },
  { where: "UTF-16BE 奇对齐", embed: (t) => wrapUtf16(t, true, 3) },
];

const ALL_EMBEDDINGS: readonly Embedding[] = [...UTF8_EMBEDDINGS, ...UTF16_EMBEDDINGS];

function quoteWith(cp: number): string {
  return `${LEFT_HALF}${String.fromCodePoint(cp)}${RIGHT_HALF}`;
}

/** 汉字每字 1 个单位（与匹配器和提取器的计法一致）。 */
function countHanUnits(text: string): number {
  return text.match(/\p{Script=Han}/gu)?.length ?? 0;
}

function formatCodePoint(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** 提取后能否找回完整原话，以及登记了这句原话的匹配器能否命中提取结果。 */
function probeBytes(quote: string, payload: Buffer): { retained: boolean; matched: boolean } {
  const joined = extractBinaryQuoteCandidateLines(payload)
    .map((l) => l.text)
    .join("\n");
  const matcher = createOwnerQuoteMatcher();
  matcher.addOwnerMessage(quote);
  return { retained: joined.includes(quote), matched: matcher.inspect(joined).matched };
}

function probe(quote: string, embedding: Embedding): { retained: boolean; matched: boolean } {
  return probeBytes(quote, embedding.embed(quote));
}

const UNASSIGNED_RE = /^\p{Cn}$/u;

function findMissedCodePoints(range: TargetRange, embedding: Embedding): readonly string[] {
  const missed: string[] = [];
  for (let cp = range.from; cp <= range.to; cp += 1) {
    if (UNASSIGNED_RE.test(String.fromCodePoint(cp))) continue;
    const result = probe(quoteWith(cp), embedding);
    if (!result.retained || !result.matched) missed.push(formatCodePoint(cp));
  }
  return missed;
}

function crossTargets(embeddings: readonly Embedding[]): readonly (TargetChar & Embedding)[] {
  return embeddings.flatMap((e) => REPRESENTATIVE_TARGETS.map((t) => ({ ...t, ...e })));
}

function crossRanges(embeddings: readonly Embedding[]): readonly (TargetRange & Embedding)[] {
  return embeddings.flatMap((e) => TARGET_RANGES.map((r) => ({ ...r, ...e })));
}

function summarizeMissed(range: TargetRange, embedding: Embedding): { missedCount: number; firstMissed: readonly string[] } {
  const missed = findMissedCodePoints(range, embedding);
  return { missedCount: missed.length, firstMissed: missed.slice(0, 8) };
}

const NO_MISSED = { missedCount: 0, firstMissed: [] };

/** 固定种子的 AES-CTR 密钥流：字节分布与随机噪声相同，但每次运行结果一样。 */
function seededNoise(seed: number, size: number): Buffer {
  const cipher = createCipheriv("aes-128-ctr", Buffer.alloc(16, seed), Buffer.alloc(16));
  return Buffer.concat([cipher.update(Buffer.alloc(size)), cipher.final()]);
}

it("[前提] 自编原话两半各不足 16 个单位、合起来超过匹配阈值；不夹字符时 6 种二进制嵌入下当前代码就能检出", () => {
  const hanOnly = /^\p{Script=Han}+$/u;
  expect(hanOnly.test(LEFT_HALF) && hanOnly.test(RIGHT_HALF)).toBe(true);
  expect(countHanUnits(LEFT_HALF)).toBeLessThan(MIN_RUN_UNITS);
  expect(countHanUnits(RIGHT_HALF)).toBeLessThan(MIN_RUN_UNITS);
  expect(countHanUnits(`${LEFT_HALF}${RIGHT_HALF}`)).toBeGreaterThanOrEqual(
    createOwnerQuoteMatcher().proseThresholdUnits,
  );
  const plain = `${LEFT_HALF}${RIGHT_HALF}`;
  expect(ALL_EMBEDDINGS.map((e) => ({ where: e.where, ...probe(plain, e) }))).toEqual(
    ALL_EMBEDDINGS.map((e) => ({ where: e.where, retained: true, matched: true })),
  );
});

it.each(crossTargets(UTF8_EMBEDDINGS))(
  "[验收标准 1] $where：原话正中夹 $target 后不被切段丢弃，且被匹配器命中",
  ({ cp, where, embed }) => {
    expect(probe(quoteWith(cp), { where, embed })).toEqual({ retained: true, matched: true });
  },
);

it.each(crossRanges(UTF8_EMBEDDINGS))(
  "[验收标准 1] $where：$range 内每个已分配码位夹在原话正中都不漏检",
  ({ range, from, to, where, embed }) => {
    expect(summarizeMissed({ range, from, to }, { where, embed })).toEqual(NO_MISSED);
  },
);

it.each(crossTargets(UTF16_EMBEDDINGS))(
  "[验收标准 2] $where：原话正中夹 $target 后不被切段丢弃，且被匹配器命中",
  ({ cp, where, embed }) => {
    expect(probe(quoteWith(cp), { where, embed })).toEqual({ retained: true, matched: true });
  },
);

it.each(crossRanges(UTF16_EMBEDDINGS))(
  "[验收标准 2] $where：$range 内每个已分配码位夹在原话正中都不漏检",
  ({ range, from, to, where, embed }) => {
    expect(summarizeMissed({ range, from, to }, { where, embed })).toEqual(NO_MISSED);
  },
);

it.each(ALL_EMBEDDINGS)(
  "[验收标准 1/2] $where：夹 ※ 的原话埋在 64KB 随机二进制中间，仍被提取并命中",
  ({ embed }) => {
    const quote = quoteWith(0x203b);
    const payload = Buffer.concat([randomBytes(32 * 1024), embed(quote), randomBytes(32 * 1024)]);
    expect(probeBytes(quote, payload)).toEqual({ retained: true, matched: true });
  },
);

it.each([1, 2, 3, 4])(
  "[验收标准 3] 1MB 随机二进制噪声（固定种子 %i）过滤后 totalChars < 256、lookupCalls < 50",
  (seed) => {
    const lines = extractBinaryQuoteCandidateLines(seededNoise(seed, ONE_MB));
    const totalChars = lines.reduce((sum, l) => sum + l.text.length, 0);
    let lookupCalls = 0;
    for (const line of lines) {
      inspectTextWithPostingLookup({
        text: line.text,
        lookupPostings: () => {
          lookupCalls += 1;
          return undefined;
        },
      });
    }
    expect(totalChars).toBeLessThan(256);
    expect(lookupCalls).toBeLessThan(50);
  },
);

it("[验收标准 4] 合法无 NUL 的 UTF-8 文本（含 ※、假名、￥、零宽字符）保留精确 1-based 行号", () => {
  const lineTwo = quoteWith(0x306e);
  const lineThree = quoteWith(0x203b);
  const lineFour = `第四行写着￥与${String.fromCodePoint(0x200b)}零宽字符和片假名カー`;
  const text = `第一行\n${lineTwo}\n${lineThree}\r\n${lineFour}\n`;
  expect(extractBinaryQuoteCandidateLines(Buffer.from(text, "utf8"))).toEqual([
    { lineNumber: 1, text: "第一行" },
    { lineNumber: 2, text: lineTwo },
    { lineNumber: 3, text: lineThree },
    { lineNumber: 4, text: lineFour },
  ]);
});

it.each(ALL_EMBEDDINGS)(
  "[验收标准 4] $where：原话正中夹 emoji 🔥 U+1F525 照旧被提取并命中（原有行为不变）",
  (embedding) => {
    expect(probe(quoteWith(0x1f525), embedding)).toEqual({ retained: true, matched: true });
  },
);

it("[验收标准 5] 测试样本全部自编：只由汉字和目标字符组成，不含本机家目录、用户名、机器名", () => {
  const samples = [
    LEFT_HALF,
    RIGHT_HALF,
    ...REPRESENTATIVE_TARGETS.map((t) => quoteWith(t.cp)),
  ].join("\n");
  expect(samples).not.toMatch(/[A-Za-z0-9/\\:@]/u);
  const privateValues = [homedir(), basename(homedir()), hostname()].filter((v) => v.length >= 3);
  for (const value of privateValues) {
    expect(samples).not.toContain(value);
  }
});
