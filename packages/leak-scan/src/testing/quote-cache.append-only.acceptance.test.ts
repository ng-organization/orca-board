// 验收：只在末尾加内容的对话只读新增的字节，没变的一个字节不读；最后一行没写完时先不入库，补完只入一次。
import { afterEach, beforeEach, expect, it } from "vitest";
import type { OwnerQuoteConversationFormat } from "../index.ts";
import {
  appendTranscript,
  countIndexed,
  countIndexedFromScratch,
  createTempQuoteWorkspace,
  ownerLine,
  replyLine,
  transcriptPath,
  updateAndFindQuotes,
  writeTranscript,
  type TempQuoteWorkspace,
} from "./quote-transcripts-test-fixture.ts";

const FORMATS: readonly OwnerQuoteConversationFormat[] = ["claude_code", "agy"];
const QUOTES = {
  first: "第一句原话：果园的梯子用完要横着放倒免得夜里起风砸坏新栽的枝条",
  second: "第二句原话：渡口的末班船遇到大雾就停在对岸不再赶着开回来",
  third: "第三句原话：图书角借出去的画册超过两个星期就在门口贴一张提醒",
} as const;

let workspace: TempQuoteWorkspace;

beforeEach(() => {
  workspace = createTempQuoteWorkspace();
});

afterEach(() => {
  workspace.remove();
});

const STARTS = [
  { size: "开头不到 4096 字节", replyBytes: 200 },
  { size: "开头远超 4096 字节", replyBytes: 300_000 },
] as const;

it.each(FORMATS.flatMap((format) => STARTS.map((start) => ({ format, ...start }))))(
  "$format：$size，每次只读新增的字节，没变时一个字节不读",
  ({ format, replyBytes }) => {
    const file = transcriptPath(workspace.root, format, "s1");
    const start = ownerLine(format, QUOTES.first) + replyLine(format, replyBytes);
    const firstAppend = replyLine(format, 5_000) + ownerLine(format, QUOTES.second);
    const secondAppend = ownerLine(format, QUOTES.third);
    const bytesRead: number[] = [];
    const update = (): readonly string[] => {
      const result = updateAndFindQuotes(workspace, QUOTES);
      bytesRead.push(result.bytesRead);
      return result.found;
    };

    writeTranscript(file, start);
    update();
    update();
    appendTranscript(file, firstAppend, 1);
    update();
    update();
    appendTranscript(file, secondAppend, 2);
    update();

    expect(update()).toEqual(["first", "second", "third"]);
    expect(bytesRead).toEqual([
      Buffer.byteLength(start),
      0,
      Buffer.byteLength(firstAppend),
      0,
      Buffer.byteLength(secondAppend),
      0,
    ]);
    expect(countIndexed(workspace)).toEqual(countIndexedFromScratch(workspace));
  },
);

const CUTS = [
  { cut: "停在半句话中间", cutAt: (line: Buffer) => Math.floor(line.length / 5) },
  { cut: "只差一个换行", cutAt: (line: Buffer) => line.length - 1 },
] as const;

it.each(FORMATS.flatMap((format) => CUTS.map((cut) => ({ format, ...cut }))))(
  "$format：最后一行没写完（$cut）时更新过，补完再更新，只入一次，不重不漏",
  ({ format, cutAt }) => {
    const file = transcriptPath(workspace.root, format, "s1");
    const complete = ownerLine(format, QUOTES.first) + replyLine(format, 9_000);
    const lastLine = Buffer.from(ownerLine(format, QUOTES.second));
    const cut = cutAt(lastLine);
    const following = ownerLine(format, QUOTES.third);
    writeTranscript(file, complete);
    updateAndFindQuotes(workspace, QUOTES);

    appendTranscript(file, lastLine.subarray(0, cut), 1);
    const halfway = updateAndFindQuotes(workspace, QUOTES);
    appendTranscript(file, lastLine.subarray(cut), 2);
    const completed = updateAndFindQuotes(workspace, QUOTES);
    appendTranscript(file, following, 3);
    const continued = updateAndFindQuotes(workspace, QUOTES);

    expect([halfway, completed, continued].map((result) => result.found)).toEqual([
      ["first"],
      ["first", "second"],
      ["first", "second", "third"],
    ]);
    expect(halfway.bytesRead + completed.bytesRead).toBe(lastLine.length);
    expect(continued.bytesRead).toBe(Buffer.byteLength(following));
    expect(countIndexed(workspace)).toEqual(countIndexedFromScratch(workspace));
  },
);
