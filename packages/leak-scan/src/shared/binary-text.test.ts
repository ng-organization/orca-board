import { expect, it } from "vitest";
import { decodeOutboundTextCandidates } from "./binary-text.ts";

function encodeUtf16Be(text: string): Buffer {
  const copy = Buffer.from(text, "utf16le");
  copy.swap16();
  return copy;
}

const SAMPLES = [
  { label: "pure ASCII", text: "title: Weekly release notes (v2.4)\nstatus: green\n" },
  {
    label: "pure Chinese prose without ASCII",
    text: "看板首页的待办列表要按截止日期从近到远排好，过期没完成的那几条单独挪到最上面并标成红色。",
  },
  {
    label: "mixed English and Chinese JSON",
    text: JSON.stringify({
      Title: "调整导入流程",
      Body: "- Note: 导出的对账单文件名里要带上月份和账户尾号\n- Target: fake-host-alpha-88",
    }),
  },
  {
    label: "surrogate pairs and symbols",
    text: "Release check 🚀 — 状态：已完成验证，准备推送！\n",
  },
] as const;

it.each(SAMPLES)("includes decoded UTF-16 LE with BOM ($label)", ({ text }) => {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  expect(decodeOutboundTextCandidates(bytes)).toContain(text);
});

it.each(SAMPLES)("includes decoded UTF-16 LE without BOM ($label)", ({ text }) => {
  const bytes = Buffer.from(text, "utf16le");
  expect(decodeOutboundTextCandidates(bytes)).toContain(text);
});

it.each(SAMPLES)("includes decoded UTF-16 BE with BOM ($label)", ({ text }) => {
  const bytes = Buffer.concat([Buffer.from([0xfe, 0xff]), encodeUtf16Be(text)]);
  expect(decodeOutboundTextCandidates(bytes)).toContain(text);
});

it.each(SAMPLES)("includes decoded UTF-16 BE without BOM ($label)", ({ text }) => {
  const bytes = encodeUtf16Be(text);
  expect(decodeOutboundTextCandidates(bytes)).toContain(text);
});

it("keeps clean UTF-8 as a single view and strips UTF-8 BOM without misclassifying short ASCII", () => {
  for (const sample of SAMPLES) {
    expect(decodeOutboundTextCandidates(Buffer.from(sample.text, "utf8"))).toEqual([sample.text]);
    const withUtf8Bom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(sample.text, "utf8"),
    ]);
    expect(decodeOutboundTextCandidates(withUtf8Bom)).toEqual([sample.text]);
  }
  expect(decodeOutboundTextCandidates(Buffer.from("N-", "utf8"))).toEqual(["N-"]);
  expect(decodeOutboundTextCandidates(Buffer.from("-N", "utf8"))).toEqual(["-N"]);
});

it("handles empty, very short, and odd-byte buffers safely without throwing", () => {
  expect(decodeOutboundTextCandidates(Buffer.alloc(0))).toEqual([]);
  expect(decodeOutboundTextCandidates(new Uint8Array([0x61]))).toEqual(["a"]);
  expect(decodeOutboundTextCandidates(Buffer.from([0x61, 0x00]))).toContain("a");
  expect(decodeOutboundTextCandidates(Buffer.from([0x00, 0x61]))).toContain("a");

  const oddLeBom = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from("hello", "utf16le"),
    Buffer.from([0x7f]),
  ]);
  expect(decodeOutboundTextCandidates(oddLeBom)).toContain("hello");

  const oddBeBom = Buffer.concat([
    Buffer.from([0xfe, 0xff]),
    encodeUtf16Be("hello"),
    Buffer.from([0x7f]),
  ]);
  expect(decodeOutboundTextCandidates(oddBeBom)).toContain("hello");

  const oddNoBomBe = Buffer.concat([encodeUtf16Be("status: clean"), Buffer.from([0x00])]);
  expect(decodeOutboundTextCandidates(oddNoBomBe)).toContain("status: clean");
});

it("retains UTF-8 view when C0 control characters appear alongside private words or quotes", () => {
  const quote = "导出的对账单文件名里要带上月份和账户尾号，不要直接覆盖旧文件";
  const utf8WithCtrl = `note\vdeploy acmecorp\x1bplan ${quote}`;
  expect(decodeOutboundTextCandidates(Buffer.from(utf8WithCtrl, "utf8"))).toContain(utf8WithCtrl);

  const withBomAndCtrl = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(utf8WithCtrl, "utf8"),
  ]);
  expect(decodeOutboundTextCandidates(withBomAndCtrl)).toContain(utf8WithCtrl);
});

it("includes UTF-16 LE/BE views for BOM-less UTF-16 containing ANSI codes, Greek, Korean, or Russian", () => {
  const quote = "导出的对账单文件名里要带上月份和账户尾号，不要直接覆盖旧文件";
  const mixedSamples = [
    `\x1b[31m${quote}\x1b[0m`,
    `Ελληνικά ${quote} τέλος`,
    `한국어안내 ${quote} 완료`,
    `Привет ${quote} готово`,
  ];
  for (const text of mixedSamples) {
    expect(decodeOutboundTextCandidates(Buffer.from(text, "utf16le"))).toContain(text);
    expect(decodeOutboundTextCandidates(encodeUtf16Be(text))).toContain(text);
  }
});

it("retains UTF-8 view and deduplicates candidates on binary buffers", () => {
  const pngAndZeroes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00,
    0xd8, 0x01, 0xe0, 0x10, 0xff, 0xff, 0x00, 0x00,
  ]);
  const candidates = decodeOutboundTextCandidates(pngAndZeroes);
  expect(candidates).toContain(pngAndZeroes.toString("utf8"));
  expect(new Set(candidates).size).toBe(candidates.length);
});
