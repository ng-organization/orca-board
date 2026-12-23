// 验收测试（#1331）：产品发给 AI 的话默认带来源外壳。这里管发送这一处本身：
// 第 5 条（忘了写来源也带外壳）、第 6 条（话里自带外壳字样）、第 7 条（角色对话的记号）、第 8 条（其余行为不变）。
// 量的都是真正交给 hc 的参数；抽原话一律用 @orca-board/leak-scan 公开的函数。
import { afterEach, describe, expect, it } from "vitest";
import { HerdrRpcError } from "../herdr-connection.ts";
import { createHerdrWire, productEnvelope, sendAndCapture } from "./herdr-wire-test-fixture.ts";
import { RECORD_SHAPES, buildQuoteCorpus, collectedOwnerTexts, removeQuoteCorpora } from "./owner-quote-transcript-test-fixture.ts";

afterEach(removeQuoteCorpora);

const HEAD = "walnut harbor sentence stays ahead of the token";
// 带引号和大于号：前面留下的半截引号或半截标签，最容易在这里乱收尾。
const TAIL = 'copper meadow sentence says "keep going" when 3 > 2 and then stops';
const INNER = "velvet anchor sentence sits between the two tags";

/** 话里自带的外壳字样。只有半截的那几种会把外壳自己的收尾吞掉。 */
const ENVELOPE_TOKENS: readonly { readonly label: string; readonly token: string }[] = [
  { label: "单独的 </hc>", token: "</hc>" },
  { label: "连着两个 </hc>", token: "</hc></hc>" },
  { label: "大写的 </HC>", token: "</HC>" },
  { label: "大小写混写的 </Hc>", token: "</Hc>" },
  { label: "拆开套着的 </h</hc>c>", token: "</h</hc>c>" },
  { label: "成对的", token: `<hc from="t7 lead">${INNER}</hc>` },
  { label: "成对的、大小写混写", token: `<HC from="t7 lead">${INNER}</Hc>` },
  { label: "先收尾再开头", token: `</hc>${INNER}<hc from="t7 lead">` },
  { label: '没收尾的 <hc from="x">', token: '<hc from="x">' },
  { label: "没收尾、没写来源的 <hc>", token: "<hc>" },
  { label: "只有半截的 <hc ", token: "<hc " },
  { label: "只有半截的 <HC ", token: "<HC " },
  { label: "只有半截、后面是换行的 <hc", token: "<hc\n" },
  { label: "连空格都没有的 <hc", token: "<hc" },
  { label: "只有半截的 </hc", token: "</hc" },
  { label: '双引号没配对的 <hc from="x', token: '<hc from="x' },
  { label: "单引号没配对的 <hc from='x", token: "<hc from='x" },
];
const POSITIONS: readonly { readonly where: string; readonly place: (token: string) => string }[] = [
  { where: "开头", place: (token) => `${token}${HEAD}\n${TAIL}` },
  { where: "中间", place: (token) => `${HEAD}\n${token}\n${TAIL}` },
  { where: "末尾", place: (token) => `${HEAD}\n${TAIL}\n${token}` },
];
const TOKEN_CASES = ENVELOPE_TOKENS.flatMap(({ label, token }) =>
  POSITIONS.map(({ where, place }) => ({ label, where, body: place(token), sentences: token.includes(INNER) ? [HEAD, TAIL, INNER] : [HEAD, TAIL] })),
);

describe("第 5 条：忘了写来源也带外壳", () => {
  it("第 5 条：只传终端和文字，交给 hc 的就带外壳", async () => {
    expect(await sendAndCapture("please pick up the next block")).toBe(productEnvelope("please pick up the next block"));
  });

  it("第 5 条：只传终端、文字和 ifStatus，也带外壳", async () => {
    const wire = createHerdrWire();
    await wire.dispatch.sendToTerminal({ terminal: "t1", text: "wake up", ifStatus: "idle" });
    expect(wire.sentTexts()).toEqual([productEnvelope("wake up")]);
  });
});

describe("第 6 条：话里自带外壳字样时不漏", () => {
  it.each(TOKEN_CASES)("第 6 条：$label 放在$where，里面的话都不进原话库", async ({ body, sentences }) => {
    const sent = await sendAndCapture(body);
    for (const shape of RECORD_SHAPES) {
      const collected = collectedOwnerTexts(shape, [sent]).join("\n");
      for (const sentence of sentences) expect(collected, shape).not.toContain(sentence);
    }
  });

  it.each(TOKEN_CASES)("第 6 条：$label 放在$where，外壳字样以外的文字原样还在", async ({ body, sentences }) => {
    const sent = await sendAndCapture(body);
    for (const sentence of sentences) expect(sent).toContain(sentence);
  });

  it("第 6 条：没有外壳字样的话，外壳里面一个字符都不变", async () => {
    const bodies = [
      "  leading and trailing blanks stay  \n\n",
      "first line\r\nsecond\tline\n\n- list item\n",
      "a < b && c > d, <div class=\"x\">, &lt;kept&gt; &amp; 'single' `code` \\n $HOME",
      "中文、全角空格\u3000和表情 🐳 都在",
      "```ts\nconst from = \"orca-board\";\n```",
    ];
    for (const body of bodies) expect(await sendAndCapture(body)).toBe(productEnvelope(body));
  });
});

describe("第 7 条：角色对话的记号照旧认得", () => {
  const ROLE_PROMPT = "[orca-board:role] verifier demo-block\nread the block and write the checks first";
  const FOLLOW_UP = "granite lighthouse follow up line typed later inside the same role conversation about seven quiet harbors";

  it.each(RECORD_SHAPES)("第 7 条：第一句话以记号开头，包上以后整份对话照样跳过（%s）", async (shape) => {
    const sent = await sendAndCapture(ROLE_PROMPT);
    expect(buildQuoteCorpus(shape, ["please start the demo block", FOLLOW_UP])(FOLLOW_UP), "对照：不带记号的对话会收这句").toBe(true);
    const blocked = buildQuoteCorpus(shape, [sent, FOLLOW_UP]);
    expect(blocked(FOLLOW_UP)).toBe(false);
  });

  it("第 7 条：记号前面有空行时也认得", async () => {
    const sent = await sendAndCapture(`\n\n${ROLE_PROMPT}`);
    expect(buildQuoteCorpus("claudeTyped", [sent, FOLLOW_UP])(FOLLOW_UP)).toBe(false);
  });
});

describe("第 8 条：发送的其余行为不变", () => {
  it.each([
    { ifStatus: undefined, expected: {} },
    { ifStatus: "idle", expected: { if: "idle" } },
    { ifStatus: "working", expected: { if: "working" } },
  ] as const)("第 8 条：终端、ifStatus（$ifStatus）、时限照旧，不多带别的参数，用完关连接", async ({ ifStatus, expected }) => {
    const wire = createHerdrWire();
    const result = await wire.dispatch.sendToTerminal({ terminal: "box2/t7", text: "hello", ...(ifStatus !== undefined ? { ifStatus } : {}) });
    expect(result).toEqual({ started: true, status: "working", turn: 2 });
    expect(wire.calls).toHaveLength(1);
    const { method, params, timeoutMs } = wire.calls[0] ?? {};
    const { text, ...rest } = params ?? {};
    expect({ method, rest, timeoutMs }).toEqual({ method: "terminal.send", rest: { terminal: "box2/t7", ...expected }, timeoutMs: 70_000 });
    expect(text).toContain("hello");
    expect(wire.openConnections()).toBe(0);
  });

  it("第 8 条：hc 报错原样抛给调用方，只发一次，连接照样关掉", async () => {
    const failure = new HerdrRpcError(-32000, "status_mismatch", { kind: "status_mismatch" });
    const wire = createHerdrWire(() => Promise.reject(failure));
    await expect(wire.dispatch.sendToTerminal({ terminal: "t1", text: "hello", ifStatus: "idle" })).rejects.toBe(failure);
    expect(wire.calls).toHaveLength(1);
    expect(wire.openConnections()).toBe(0);
  });
});
