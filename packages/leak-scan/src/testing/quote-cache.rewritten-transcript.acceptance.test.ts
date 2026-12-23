// 验收：已经入库的对话被原地改写（文件编号不变、开头 4096 字节不变），下一次更新后以改写后的内容为准。
// 只看公开函数的结果：更新以后查不查得到、读了多少字节、库里一共几条；怎么发现改写、存什么都不管。
import { afterEach, beforeEach, expect, it } from "vitest";
import type { OwnerQuoteConversationFormat } from "../index.ts";
import {
  appendTranscript,
  countIndexed,
  countIndexedFromScratch,
  createTempQuoteWorkspace,
  ownerLine,
  replyLine,
  rewriteTranscriptInPlace,
  transcriptPath,
  updateAndFindQuotes,
  writeTranscript,
  type TempQuoteWorkspace,
} from "./quote-transcripts-test-fixture.ts";

const HEAD_BYTES = 4096;
const LINE_BYTES = 600;
const FORMATS: readonly OwnerQuoteConversationFormat[] = ["claude_code", "agy"];
const QUOTES = {
  opening: "开场原话：温室里的番茄苗每天早上先量一遍土壤湿度再决定要不要浇水",
  replaced: "改写前的原话：灯塔看守人把潮汐表抄成三份分别钉在厨房走廊和瞭望台",
  rewritten: "改写后的原话：陶艺教室的窑炉降到两百度以下才允许学员开门取作品",
  closing: "收尾原话：山谷里的邮差决定冬天改走河边那条路避开结冰的木桥",
  appended: "末尾新加的原话：钟表铺把停走的座钟按年代排好每个月轮流修两台",
} as const;

let workspace: TempQuoteWorkspace;

beforeEach(() => {
  workspace = createTempQuoteWorkspace();
});

afterEach(() => {
  workspace.remove();
});

interface Layout {
  readonly bytesBefore: number;
  readonly bytesAfter: number;
}

/** 开场一行、垫到指定字节、目标行、再垫一段、收尾一行；bytesAfter 为 0 时目标行就是最后一行。 */
function conversation(
  format: OwnerQuoteConversationFormat,
  layout: Layout,
  target: string,
): string {
  const head = ownerLine(format, QUOTES.opening) + replyLine(format, layout.bytesBefore - LINE_BYTES);
  const tail =
    layout.bytesAfter === 0
      ? ""
      : replyLine(format, layout.bytesAfter) + ownerLine(format, QUOTES.closing);
  return head + target + tail;
}

const MIDDLE: Layout = { bytesBefore: 12_000, bytesAfter: 12_000 };
const REWRITES = [
  { how: "大小不变", lineBytes: LINE_BYTES, appended: false },
  { how: "改写的同时末尾又加了内容", lineBytes: LINE_BYTES, appended: true },
  { how: "改写后变大", lineBytes: LINE_BYTES + 777, appended: false },
] as const;

it.each(FORMATS.flatMap((format) => REWRITES.map((rewrite) => ({ format, ...rewrite }))))(
  "$format：$how，新原话查得到，旧原话查不到",
  ({ format, lineBytes, appended }) => {
    const file = transcriptPath(workspace.root, format, "s1");
    writeTranscript(file, conversation(format, MIDDLE, ownerLine(format, QUOTES.replaced)));
    expect(updateAndFindQuotes(workspace, QUOTES).found).toEqual(["opening", "replaced", "closing"]);

    const next =
      conversation(format, MIDDLE, ownerLine(format, QUOTES.rewritten, lineBytes)) +
      (appended ? ownerLine(format, QUOTES.appended) : "");
    rewriteTranscriptInPlace(file, next, 1);

    expect(updateAndFindQuotes(workspace, QUOTES).found).toEqual([
      "opening",
      "rewritten",
      "closing",
      ...(appended ? ["appended"] : []),
    ]);
  },
);

const POSITIONS = [
  { where: "紧挨在 4096 字节后面", layout: { bytesBefore: HEAD_BYTES, bytesAfter: 12_000 } },
  { where: "离开头和末尾都有几十万字节", layout: { bytesBefore: 400_000, bytesAfter: 400_000 } },
  { where: "读过的最后一行", layout: { bytesBefore: 12_000, bytesAfter: 0 } },
] as const;

it.each(FORMATS.flatMap((format) => POSITIONS.map((position) => ({ format, ...position }))))(
  "$format：改写的位置：$where，也重读",
  ({ format, layout }) => {
    const file = transcriptPath(workspace.root, format, "s1");
    const closing = layout.bytesAfter === 0 ? [] : ["closing"];
    writeTranscript(file, conversation(format, layout, ownerLine(format, QUOTES.replaced)));
    expect(updateAndFindQuotes(workspace, QUOTES).found).toEqual(["opening", "replaced", ...closing]);

    rewriteTranscriptInPlace(file, conversation(format, layout, ownerLine(format, QUOTES.rewritten)), 1);

    expect(updateAndFindQuotes(workspace, QUOTES).found).toEqual(["opening", "rewritten", ...closing]);
  },
);

it.each(FORMATS)("%s：改写的是后来增量读进来的那一段，也重读", (format) => {
  const file = transcriptPath(workspace.root, format, "s1");
  const start = ownerLine(format, QUOTES.opening);
  const later = (text: string): string =>
    replyLine(format, 9_000) + ownerLine(format, text) + replyLine(format, 9_000);
  writeTranscript(file, start);
  updateAndFindQuotes(workspace, QUOTES);
  appendTranscript(file, later(QUOTES.replaced), 1);
  expect(updateAndFindQuotes(workspace, QUOTES).found).toEqual(["opening", "replaced"]);

  rewriteTranscriptInPlace(file, start + later(QUOTES.rewritten), 2);

  expect(updateAndFindQuotes(workspace, QUOTES).found).toEqual(["opening", "rewritten"]);
});

it.each(FORMATS)("%s：重读以后回到平常：没变不读，追加只读新增，再改写还认得出", (format) => {
  const file = transcriptPath(workspace.root, format, "s1");
  const rewritten = conversation(format, MIDDLE, ownerLine(format, QUOTES.rewritten));
  const appended = ownerLine(format, QUOTES.appended);
  writeTranscript(file, conversation(format, MIDDLE, ownerLine(format, QUOTES.replaced)));
  updateAndFindQuotes(workspace, QUOTES);
  rewriteTranscriptInPlace(file, rewritten, 1);
  expect(updateAndFindQuotes(workspace, QUOTES).found).toEqual(["opening", "rewritten", "closing"]);
  expect(countIndexed(workspace)).toEqual(countIndexedFromScratch(workspace));

  expect(updateAndFindQuotes(workspace, QUOTES).bytesRead).toBe(0);
  appendTranscript(file, appended, 2);
  expect(updateAndFindQuotes(workspace, QUOTES).bytesRead).toBe(Buffer.byteLength(appended));

  const again = conversation(format, MIDDLE, ownerLine(format, QUOTES.replaced)) + appended;
  rewriteTranscriptInPlace(file, again, 3);
  expect(updateAndFindQuotes(workspace, QUOTES).found).toEqual([
    "opening",
    "replaced",
    "closing",
    "appended",
  ]);
  expect(countIndexed(workspace)).toEqual(countIndexedFromScratch(workspace));
});
