// 验收测试（#1331）：交办人在看板上打的字不带来源外壳。
// 第 4 条（一个字节都不变，斜杠命令两种发法不变）、第 2 条（照样进原话库、照样拦得住）。
// 只从 OwnerSendService 发，只看假连接收到的参数；那处怎么「明说是交办人打的」由实现定，这里不绑。
import { afterEach, describe, expect, it } from "vitest";
import { sendAndCapture } from "../../adapters/herdr/herdr-wire-test-fixture.ts";
import {
  RECORD_SHAPES, buildQuoteCorpus, collectedOwnerTexts, removeQuoteCorpora,
} from "../../adapters/herdr/owner-quote-transcript-test-fixture.ts";
import { sendAsOwner } from "./owner-message-test-fixture.ts";

afterEach(removeQuoteCorpora);

const FILE_NAME = "packages/demo-kit/src/quokka-lantern/velvet-parade-orbit-timber-walnut.acceptance.integration.test.ts";

async function rpcOf(text: string, options?: Parameters<typeof sendAsOwner>[1]) {
  return (await sendAsOwner(text, options)).calls.map(({ method, params }) => ({ method, params }));
}

describe("第 4 条：交办人打的字一个字节都不变", () => {
  it.each([
    { label: "普通文字", text: "先看一下 README 再动手，a < b && c > d" },
    { label: "多行、带首尾空白", text: "  第一行\n\n第二行\r\n\t- 第三行  \n" },
    { label: "自己打了成对的 <hc …>", text: '照这段回他：<hc from="t7 lead">先别合并</hc> 就行' },
    { label: "自己打了没收尾的 <hc 和单独的 </hc>", text: '</hc> 前面有个收尾，后面 <hc from="t7' },
    { label: "整条就像产品的外壳", text: '<hc from="orca-board">这句是我自己打的</hc>' },
  ])("第 4 条：$label，原样交给 hc", async ({ text }) => {
    expect(await rpcOf(text)).toEqual([{ method: "terminal.send", params: { terminal: "t1", text, if: "idle" } }]);
  });

  it("第 4 条：带图片路径", async () => {
    expect(await rpcOf("看这两张图", { imagePaths: ["/tmp/demo-a.png", "/tmp/demo-b.png"] })).toEqual([
      { method: "terminal.send", params: { terminal: "t1", text: "看这两张图\n\n/tmp/demo-a.png\n/tmp/demo-b.png", if: "idle" } },
    ]);
  });

  it("第 4 条：对方正忙时发的", async () => {
    expect(await rpcOf("忙完再看这条", { state: "working" })).toEqual([
      { method: "terminal.send", params: { terminal: "t1", text: "忙完再看这条", if: "working" } },
    ]);
  });

  it("第 4 条：对方正忙时发的斜杠命令，整条原样发", async () => {
    expect(await rpcOf("/compact 保留要点", { state: "working" })).toEqual([
      { method: "terminal.send", params: { terminal: "t1", text: "/compact 保留要点", if: "working" } },
    ]);
  });

  it("第 4 条：不带参数的斜杠命令整条逐键打", async () => {
    expect(await rpcOf("/clear")).toEqual([
      { method: "terminal.keys", params: { terminal: "t1", keys: ["/", "c", "l", "e", "a", "r", "enter"] } },
    ]);
  });

  it("第 4 条：带参数的斜杠命令，命令逐键打、参数另发", async () => {
    expect(await rpcOf("/compact 保留 <hc 这几个字")).toEqual([
      { method: "terminal.keys", params: { terminal: "t1", keys: ["/", "c", "o", "m", "p", "a", "c", "t", "space"] } },
      { method: "terminal.send", params: { terminal: "t1", text: "保留 <hc 这几个字", if: "idle" } },
    ]);
  });
});

describe("第 2 条：交办人打的照样拦得住", () => {
  const OWNER_WORDS = "the owner typed marble canyon sparrow kettle ribbon lantern harbor by hand on the board today";

  it.each(RECORD_SHAPES)("第 2 条：同一个文件名由交办人打出来，照样会中（%s）", async (shape) => {
    const sent = (await sendAsOwner(`看一下 ${FILE_NAME} 这个文件`)).sentTexts();
    expect(buildQuoteCorpus(shape, sent)(FILE_NAME)).toBe(true);
  });

  it.each(RECORD_SHAPES)("第 2 条：前面有产品的话，后面交办人那句照样会中（%s）", async (shape) => {
    const product = await sendAndCapture(`[wg-501-demo01] m1:t2 (worker) done #1: see ${FILE_NAME}`);
    const owner = (await sendAsOwner(OWNER_WORDS)).sentTexts();
    expect(buildQuoteCorpus(shape, [product, ...owner])(OWNER_WORDS)).toBe(true);
  });

  it.each(RECORD_SHAPES)("第 1、2 条：同一份对话里只收交办人那句，不收产品那句（%s）", async (shape) => {
    const product = await sendAndCapture(`[wg-501-demo01] m1:t2 (worker) done #1: see ${FILE_NAME}`);
    const owner = (await sendAsOwner(OWNER_WORDS)).sentTexts();
    expect(collectedOwnerTexts(shape, [product, ...owner])).toEqual([OWNER_WORDS]);
    expect(buildQuoteCorpus(shape, [product, ...owner])(FILE_NAME)).toBe(false);
  });
});
