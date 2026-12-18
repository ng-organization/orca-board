import { createCipheriv, randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import {
  createOwnerQuoteMatcher,
  extractBinaryQuoteCandidateLines,
  inspectTextWithPostingLookup,
} from "../index.ts";

const QUOTE_ZH =
  "发布之前先把测试环境里的旧数据全部清掉，再用新的种子数据从头跑一遍完整的回归测试";
const QUOTE_EN =
  "always clear all stale fixture databases before running the full release regression suite from scratch";

const ONE_MB = 1024 * 1024;

function seededNoise(seed: number, size: number): Buffer {
  const cipher = createCipheriv("aes-256-ctr", Buffer.alloc(32, seed), Buffer.alloc(16));
  return Buffer.concat([cipher.update(Buffer.alloc(size)), cipher.final()]);
}

it.each([1, 2, 3, 4])(
  "filters out 1MB of deterministic pseudo-random binary noise (seed %i) with near-zero posting lookups",
  (seed) => {
    const randomPayload = seededNoise(seed, ONE_MB);
    const lines = extractBinaryQuoteCandidateLines(randomPayload);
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

it("retains UTF-8, NUL-prefixed, emoji-containing, and UTF-16LE/BE quotes embedded inside random binary", () => {
  const utf16Be = Buffer.from(QUOTE_ZH, "utf16le");
  utf16Be.swap16();
  const payload = Buffer.concat([
    randomBytes(64 * 1024),
    Buffer.from([0x00, 0x01, 0x02]),
    Buffer.from(`注意🔥${QUOTE_ZH}\n`, "utf8"),
    Buffer.from([0x00, 0xff, 0x00]), // odd alignment for UTF-16LE
    Buffer.from(QUOTE_EN, "utf16le"),
    Buffer.from([0x00, 0x00]),
    utf16Be,
  ]);
  const lines = extractBinaryQuoteCandidateLines(payload);
  const joined = lines.map((l) => l.text).join("\n");

  const zhMatcher = createOwnerQuoteMatcher();
  zhMatcher.addOwnerMessage(QUOTE_ZH);
  const enMatcher = createOwnerQuoteMatcher();
  enMatcher.addOwnerMessage(QUOTE_EN);

  expect(zhMatcher.inspect(joined).matched).toBe(true);
  expect(enMatcher.inspect(joined).matched).toBe(true);
});

it("keeps exact line numbers for valid NUL-free UTF-8 text (e.g. .gitattributes -diff)", () => {
  const text = `line one\nline two\n${QUOTE_ZH}\nline four\n`;
  const lines = extractBinaryQuoteCandidateLines(Buffer.from(text, "utf8"));
  expect(lines).toEqual([
    { lineNumber: 1, text: "line one" },
    { lineNumber: 2, text: "line two" },
    { lineNumber: 3, text: QUOTE_ZH },
    { lineNumber: 4, text: "line four" },
  ]);
});

it("does not split binary quotes containing symbols, kana, fullwidth currency, zero-width, or variation-selector chars", () => {
  const left = "整理旧笔记顺手把每个章节按";
  const right = "主题分类再放回文件夹里面去";
  const markers = [
    "※",
    "→",
    "あ",
    "カ",
    "￥",
    "\u200b",
    "\u200c",
    "\u200d",
    "\ufe00",
    "\ufe0f",
    "⚠️",
    "❤️",
    "✔️",
    "☀️",
    "▶️",
  ];

  for (const marker of markers) {
    const quote = `${left}${marker}${right}`;
    const utf16Be = Buffer.from(quote, "utf16le");
    utf16Be.swap16();
    const embeddings = [
      Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from(quote, "utf8"), Buffer.from([0x00])]),
      Buffer.concat([Buffer.from([0xff, 0xc0]), Buffer.from(quote, "utf8"), Buffer.from([0xfe])]),
      Buffer.concat([Buffer.alloc(2), Buffer.from(quote, "utf16le"), Buffer.alloc(2)]),
      Buffer.concat([Buffer.alloc(3), utf16Be, Buffer.alloc(3)]),
    ];
    const matcher = createOwnerQuoteMatcher();
    matcher.addOwnerMessage(quote);
    for (const payload of embeddings) {
      const joined = extractBinaryQuoteCandidateLines(payload)
        .map((l) => l.text)
        .join("\n");
      expect(joined).toContain(quote);
      expect(matcher.inspect(joined).matched).toBe(true);
    }
  }
});
