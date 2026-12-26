import { expect, it } from "vitest";
import { initTailCursorAtEof } from "./jsonl-cursor-reader.ts";
import { scanWideLineBackward, scanWideLineForward, splitCompleteLinesFromBuffer } from "./jsonl-line-scanner.ts";
import type { FileRangeResult, FileSliceReaderPort } from "./local-file-slice-reader.ts";

function makeMemoryReader(buf: Buffer, expectedPath: string): FileSliceReaderPort {
  const slice = (filePath: string, offsetBytes: number, maxBytes: number): FileRangeResult => {
    expect(filePath).toBe(expectedPath);
    const start = Math.max(0, Math.min(offsetBytes, buf.length));
    const end = Math.min(buf.length, start + Math.max(0, maxBytes));
    return {
      exists: true,
      inode: "mem-1",
      sizeBytes: buf.length,
      offsetBytes: start,
      bytes: buf.subarray(start, end),
    };
  };
  return {
    statFile: () => Promise.resolve({ exists: true, inode: "mem-1", sizeBytes: buf.length, mtimeMs: 0 }),
    readRange: (filePath, offsetBytes, maxBytes) => Promise.resolve(slice(filePath, offsetBytes, maxBytes)),
    readTail: (filePath, maxBytes) => Promise.resolve(slice(filePath, Math.max(0, buf.length - maxBytes), maxBytes)),
  };
}

const OVER_8_MIB = 8 * 1024 * 1024 + 64;

it("marks lines over 8 MiB as oversized in splitCompleteLinesFromBuffer", () => {
  const payload = Buffer.alloc(OVER_8_MIB, 0x61);
  const buf = Buffer.concat([payload, Buffer.from("\n{\"ok\":1}\n", "utf8")]);
  const res = splitCompleteLinesFromBuffer(buf, 0);
  expect(res.lines).toHaveLength(2);
  expect(res.lines[0]).toEqual({ text: "", startOffset: 0, endOffset: OVER_8_MIB + 1, oversized: true });
  expect(res.lines[1]?.text).toBe("{\"ok\":1}");
  expect(res.lines[1]?.oversized).toBe(false);
});

it("handles oversized lines and partial EOF in scanWideLineForward", async () => {
  const huge = Buffer.concat([Buffer.alloc(OVER_8_MIB, 0x62), Buffer.from("\n", "utf8")]);
  const hugeReader = makeMemoryReader(huge, "huge.jsonl");
  const wide = await scanWideLineForward({
    reader: hugeReader,
    filePath: "huge.jsonl",
    startOffset: 0,
    initialBytes: huge.subarray(0, 1024),
    fileSizeBytes: huge.length,
    sliceBytes: 2 * 1024 * 1024,
  });
  expect(wide).toEqual({ text: "", startOffset: 0, endOffset: huge.length, oversized: true });

  const partial = Buffer.from("{\"unterminated\":\"abc", "utf8");
  const partialReader = makeMemoryReader(partial, "partial.jsonl");
  const eofRes = await scanWideLineForward({
    reader: partialReader,
    filePath: "partial.jsonl",
    startOffset: 0,
    initialBytes: partial.subarray(0, 5),
    fileSizeBytes: partial.length,
    sliceBytes: 4,
  });
  expect(eofRes).toBeNull();
});

it("scans a wide complete line backward across chunks and aligns initTailCursorAtEof", async () => {
  const line0 = "{\"n\":0}\n";
  const line1 = `{"n":1,"pad":"${"x".repeat(200)}"}\n`;
  const trailingPartial = "{\"n\":2";
  const withWide = Buffer.from(`${line0}${line1}`, "utf8");
  const back = await scanWideLineBackward({
    reader: makeMemoryReader(withWide, "wide.jsonl"),
    filePath: "wide.jsonl",
    clampedEnd: withWide.length,
    sliceBytes: 32,
  });
  expect(back.chunkStartOffset).toBe(Buffer.byteLength(line0, "utf8"));
  expect(back.chunkStartOffset).toBeLessThan(withWide.length);
  expect(back.chunkEndOffset).toBe(withWide.length);
  expect(back.lines.map((l) => l.text)).toEqual([line1.slice(0, -1)]);

  const wideInitBuf = Buffer.from(`${line0}${line1}${"y".repeat(80)}`, "utf8");
  const wideInit = await initTailCursorAtEof(makeMemoryReader(wideInitBuf, "wide.jsonl"), "wide.jsonl", 64);
  expect(wideInit.exists).toBe(true);
  expect(wideInit.eofCompleteOffset).toBe(withWide.length);
  expect(wideInit.warmupLines.map((l) => l.text)).toEqual([line1.slice(0, -1)]);

  const partialBuf = Buffer.from(`${line0}${trailingPartial}`, "utf8");
  const partialInit = await initTailCursorAtEof(makeMemoryReader(partialBuf, "partial.jsonl"), "partial.jsonl", 1024);
  expect(partialInit.eofCompleteOffset).toBe(Buffer.byteLength(line0, "utf8"));
  expect(partialInit.warmupLines.map((l) => l.text)).toEqual([line0.slice(0, -1)]);
});
