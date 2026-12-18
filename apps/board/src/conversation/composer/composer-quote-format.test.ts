import { describe, expect, it } from "vitest";
import {
  extractQuotePreviewLine,
  parseLeadingQuotedMessage,
} from "./composer-quote-format.ts";

// #515 验收测试：formatQuotedMessage 的发送格式（验收标准第 1 条）。
// 小单只规定「composer/ 下新文件里导出」，没定文件名，所以按导出名在本目录里找。

interface Quote {
  readonly text: string;
  readonly fromCode: boolean;
}

const composerModules = import.meta.glob<Record<string, unknown>>(
  ["./*.ts", "./*.tsx", "!./*.test.ts", "!./*.test.tsx"],
  { eager: true },
);

function format(quotes: readonly Quote[], text: string): string {
  const owners = Object.entries(composerModules).filter(
    ([, mod]) => typeof mod["formatQuotedMessage"] === "function",
  );
  const found = owners[0];
  if (found === undefined) {
    throw new Error("apps/board/src/conversation/composer/ 下没有文件导出 formatQuotedMessage");
  }
  const fn = found[1]["formatQuotedMessage"];
  if (typeof fn !== "function") throw new Error("formatQuotedMessage 不是函数");
  const result: unknown = Reflect.apply(fn, undefined, [quotes, text]);
  if (typeof result !== "string") throw new Error("formatQuotedMessage 没返回字符串");
  return result;
}

const plain = (text: string): Quote => ({ text, fromCode: false });
const code = (text: string): Quote => ({ text, fromCode: true });

describe("验收 1：formatQuotedMessage 的格式", () => {
  it("验收1-每行前加「> 」，只发引用时末尾不留空行", () => {
    expect(format([plain("第一行\n第二行")], "")).toBe("> 第一行\n> 第二行");
  });

  it("验收1-段内空行写成单独的「>」", () => {
    expect(format([plain("a\n\nb")], "")).toBe("> a\n>\n> b");
  });

  it("验收1-\\r\\n 统一成 \\n", () => {
    expect(format([plain("a\r\nb\r\n\r\nc")], "")).toBe("> a\n> b\n>\n> c");
  });

  it("验收1-每段首尾的空白行去掉", () => {
    expect(format([plain("\n  \nhello\nworld\n\t\n\n")], "")).toBe("> hello\n> world");
  });

  it("验收1-代码段包成「> ```」围栏，缩进原样保留", () => {
    expect(format([code("function f() {\n  return 1;\n}")], "")).toBe(
      "> ```\n> function f() {\n>   return 1;\n> }\n> ```",
    );
  });

  it("验收1-代码段去首尾空白行时不吃掉首行缩进", () => {
    expect(format([code("\n    indented\n  less\n")], "")).toBe(
      "> ```\n>     indented\n>   less\n> ```",
    );
  });

  it("验收1-代码段原文带 ``` 时围栏比最长连续反引号多一个", () => {
    expect(format([code("```ts\nconst a = 1;\n```")], "")).toBe(
      "> ````\n> ```ts\n> const a = 1;\n> ```\n> ````",
    );
    expect(format([code("x ````` y")], "")).toBe("> ``````\n> x ````` y\n> ``````");
  });

  it("验收1-代码段原文没有 ``` 时围栏用三个反引号", () => {
    expect(format([code("use `a` here")], "")).toBe("> ```\n> use `a` here\n> ```");
  });

  it("验收1-多段之间空一行（不带「>」）", () => {
    expect(format([plain("a"), code("x"), plain("b\nc")], "")).toBe(
      "> a\n\n> ```\n> x\n> ```\n\n> b\n> c",
    );
  });

  it("验收1-有补的话：最后一段后空一行再接补的话，补的话原样", () => {
    expect(format([plain("a")], "补充说明\n第二行  ")).toBe("> a\n\n补充说明\n第二行  ");
    expect(format([plain("a"), plain("b")], "\n  hi")).toBe("> a\n\n> b\n\n\n  hi");
  });

  it("验收1-没有引用时返回值跟补的话完全一样", () => {
    for (const text of ["", "x", "  hello\r\n", "> 已经是引用\n\n"]) {
      expect(format([], text)).toBe(text);
    }
  });
});

describe("#655 U19：extractQuotePreviewLine 与 parseLeadingQuotedMessage", () => {
  it("extractQuotePreviewLine 只取第一行非空内容", () => {
    expect(extractQuotePreviewLine("\n  \n  first line  \nsecond line")).toBe("first line");
    expect(extractQuotePreviewLine("   \n\t ")).toBe("");
  });

  it("解析单段与多段普通引用和 fenced 代码块引用，提取各自首行与后续正文", () => {
    const formatted = format(
      [plain("第一段首行\n第一段次行"), code("export function demo() {\n  return 1;\n}")],
      "就这样改，顺便补测试",
    );
    expect(parseLeadingQuotedMessage(formatted)).toEqual({
      quotes: [
        { previewLine: "第一段首行", fromCode: false },
        { previewLine: "export function demo() {", fromCode: true },
      ],
      body: "就这样改，顺便补测试",
    });
  });

  it("支持 4 反引号代码块引用以及仅发引用无补话的消息", () => {
    const onlyQuotes = format([code("```ts\nconst a = 1;\n```")], "");
    expect(parseLeadingQuotedMessage(onlyQuotes)).toEqual({
      quotes: [{ previewLine: "```ts", fromCode: true }],
      body: "",
    });
  });

  it("不误解析正文中间出现的 > 符号或无空行分隔的普通文本", () => {
    const midGt = "# 不是标题\n- 不是列表\n> 不是引用";
    expect(parseLeadingQuotedMessage(midGt)).toEqual({ quotes: [], body: midGt });

    const noBlankSep = "> line1\nimmediate line2";
    expect(parseLeadingQuotedMessage(noBlankSep)).toEqual({ quotes: [], body: noBlankSep });
  });

  it("严格只认「>」或「> 」，不把 >= / >100 / >>> 等比较符或 REPL 提示符误吃为引用", () => {
    for (const bodyOnly of [">= 10\n\n原因说明", ">100", ">>> a\n>>> b\n\n结果"]) {
      expect(parseLeadingQuotedMessage(bodyOnly)).toEqual({ quotes: [], body: bodyOnly });
    }
    expect(parseLeadingQuotedMessage("> 引用首行\n\n>= 10\n\n补充")).toEqual({
      quotes: [{ previewLine: "引用首行", fromCode: false }],
      body: ">= 10\n\n补充",
    });
  });

  it("正常解析嵌套「> > line」、含空行「>」的多行引用以及孤立 CR 换行", () => {
    expect(parseLeadingQuotedMessage("> > nested quote\n\n回复正文")).toEqual({
      quotes: [{ previewLine: "> nested quote", fromCode: false }],
      body: "回复正文",
    });
    expect(parseLeadingQuotedMessage("> 第一段首行\r>\r> 第一段末行\r\r第二段正文")).toEqual({
      quotes: [{ previewLine: "第一段首行", fromCode: false }],
      body: "第二段正文",
    });
  });
});
