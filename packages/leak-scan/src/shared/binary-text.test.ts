import { expect, it } from "vitest";
import { decodeOutboundTextBytes } from "./binary-text.ts";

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

it.each(SAMPLES)("decodes UTF-16 LE with BOM ($label)", ({ text }) => {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  expect(decodeOutboundTextBytes(bytes)).toBe(text);
});

it.each(SAMPLES)("decodes UTF-16 LE without BOM ($label)", ({ text }) => {
  const bytes = Buffer.from(text, "utf16le");
  expect(decodeOutboundTextBytes(bytes)).toBe(text);
});

it.each(SAMPLES)("decodes UTF-16 BE with BOM ($label)", ({ text }) => {
  const bytes = Buffer.concat([Buffer.from([0xfe, 0xff]), encodeUtf16Be(text)]);
  expect(decodeOutboundTextBytes(bytes)).toBe(text);
});

it.each(SAMPLES)("decodes UTF-16 BE without BOM ($label)", ({ text }) => {
  const bytes = encodeUtf16Be(text);
  expect(decodeOutboundTextBytes(bytes)).toBe(text);
});

it("preserves standard UTF-8 and strips UTF-8 BOM without misclassifying short ASCII", () => {
  for (const sample of SAMPLES) {
    expect(decodeOutboundTextBytes(Buffer.from(sample.text, "utf8"))).toBe(sample.text);
    const withUtf8Bom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(sample.text, "utf8"),
    ]);
    expect(decodeOutboundTextBytes(withUtf8Bom)).toBe(sample.text);
  }
  expect(decodeOutboundTextBytes(Buffer.from("N-", "utf8"))).toBe("N-");
  expect(decodeOutboundTextBytes(Buffer.from("-N", "utf8"))).toBe("-N");
});

it("handles empty, very short, and odd-byte buffers safely without throwing", () => {
  expect(decodeOutboundTextBytes(Buffer.alloc(0))).toBe("");
  expect(decodeOutboundTextBytes(new Uint8Array([0x61]))).toBe("a");
  expect(decodeOutboundTextBytes(Buffer.from([0xff, 0xfe]))).toBe("");
  expect(decodeOutboundTextBytes(Buffer.from([0xfe, 0xff]))).toBe("");
  expect(decodeOutboundTextBytes(Buffer.from([0x61, 0x00]))).toBe("a");
  expect(decodeOutboundTextBytes(Buffer.from([0x00, 0x61]))).toBe("a");

  const oddLeBom = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from("hello", "utf16le"),
    Buffer.from([0x7f]),
  ]);
  expect(decodeOutboundTextBytes(oddLeBom)).toBe("hello");

  const oddBeBom = Buffer.concat([
    Buffer.from([0xfe, 0xff]),
    encodeUtf16Be("hello"),
    Buffer.from([0x7f]),
  ]);
  expect(decodeOutboundTextBytes(oddBeBom)).toBe("hello");

  const oddNoBomBe = Buffer.concat([encodeUtf16Be("status: clean"), Buffer.from([0x00])]);
  expect(decodeOutboundTextBytes(oddNoBomBe)).toBe("status: clean");
});

it("does not misclassify binary headers or zero-padded binary data as UTF-16 text", () => {
  const pngAndZeroes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00,
    0xd8, 0x01, 0xe0, 0x10, 0xff, 0xff, 0x00, 0x00,
  ]);
  expect(decodeOutboundTextBytes(pngAndZeroes)).toBe(pngAndZeroes.toString("utf8"));
});
