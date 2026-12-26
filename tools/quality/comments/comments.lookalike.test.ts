import { describe, expect, it } from "vitest";
import { checkFileComments, extractComments } from "../check-comments.ts";
import { sg } from "./comments.acceptance-test-fixture.ts";

const textsOf = (file: string, code: string): readonly string[] =>
  extractComments(file, code).map((comment) => comment.text);

describe("JSX 文本里长得像注释的不算", () => {
  it.each([
    { label: "文本以双斜线开头", code: "export const A = () => <code>// 示例</code>;\n" },
    { label: "文本以块注释样子开头", code: "export const A = () => <code>/* 示例 */</code>;\n" },
    { label: "文本另起一行", code: "export const A = () => (\n  <p>\n    // 示例\n    /* 示例 */\n  </p>\n);\n" },
    { label: "紧跟在表达式后面", code: "export const A = () => <p>{name}// 示例</p>;\n" },
    { label: "紧跟在子元素后面", code: "export const A = () => <p><b>x</b> /* 示例 */</p>;\n" },
    { label: "在空标签片段里", code: "export const A = () => <>// 示例</>;\n" },
  ])("$label", ({ code }) => {
    expect(textsOf("src/view.tsx", code)).toEqual([]);
  });

  it("同一个元素里，文本不算、花括号和标签里的真注释照抽", () => {
    const code = "export const A = () => <p /* 真一 */>// 示例{/* 真二 */}</p>;\n";
    expect(textsOf("src/view.tsx", code)).toEqual(["/* 真一 */", "/* 真二 */"]);
  });
});

describe("一段文档注释只抽一次，里面的双斜线不另算一条", () => {
  it.each([
    ["src/a.mjs", "/** @type {number} // 说明 */", "export const a = 1;\n"],
    ["src/a.ts", "/**\n * 见 https://nodejs.org/api/fs.html\n * @param a // 说明\n */", "export function f(a: number) { return a; }\n"],
  ])("%s", (file, doc, rest) => {
    const code = `${doc}\n${rest}`;
    expect(textsOf(file, code)).toEqual([doc]);
    expect(checkFileComments(file, code)).toEqual([]);
  });
});

describe("Shell 按 bash 的认法分注释", () => {
  it.each([
    { label: "变量展开后紧跟井号", line: "key=${a}#${b}" },
    { label: "命令替换后紧跟井号", line: "key=$(id)#tail" },
    { label: "反引号后紧跟井号", line: "key=`id`#tail" },
    { label: "花括号后紧跟井号", line: "echo {#a,b}" },
    { label: "花括号展开收尾后紧跟井号", line: "echo {a,b}#c" },
    { label: "展开式里的 ANSI 引号带转义单引号", line: "echo ${v:-$'it\\'s'}" },
    {
      label: "双引号命令替换里的 case 分支",
      line: 'val="$(\ncase "$x" in\nfoo) echo " # 假" ;;\nesac\n)"',
    },
    { label: "正则分组里的井号", line: "[[ $l =~ ^(#|$) ]] && echo ok" },
    { label: "算术命令里的左移", line: "(( x = 1 << 2 ))" },
    { label: "for 循环里的左移赋值", line: "for ((i=1;i<9;i<<=1)); do :; done" },
    { label: "展开式里没配对的花括号", line: "echo ${l%%{*}" },
  ])("$label：这行没有注释，后面的真注释不漏", ({ line }) => {
    expect(textsOf("tools/a.sh", `${line}\n# 真注释\necho ok # 行尾\n`)).toEqual(["# 真注释", "# 行尾"]);
  });

  it("/bin/sh 脚本的双引号展开式里，单引号是普通字符", () => {
    const code = "#!/bin/sh\necho \"${v:-don't}\"\n# 真注释\n";
    expect(textsOf("tools/a.sh", code)).toEqual(["#!/bin/sh", "# 真注释"]);
  });

  it("反引号里另起一行的真注释照抽", () => {
    expect(textsOf("tools/a.sh", "v=`\n# 真注释\nid\n`\n")).toEqual(["# 真注释"]);
  });

  it("反引号里的真注释带单引号，不吞掉后面的注释", () => {
    expect(textsOf("tools/a.sh", "v=`\n# don't\nid\n`\n# 后面\n")).toEqual(["# don't", "# 后面"]);
  });
});

describe("Python 按官方词法分注释", () => {
  it.each([
    { label: "原始字符串以两个反斜线结尾", code: 'p = r"\\\\"  # 真注释\n', expected: ["# 真注释"] },
    { label: "原始字符串后面还有带井号的字符串", code: 'p = s.split(r"\\\\") + ["# 假"]\n', expected: [] },
    { label: "三引号原始字符串以两个反斜线结尾", code: 's = r"""foo\\\\"""\n# 真注释\n', expected: ["# 真注释"] },
    { label: "多行格式串表达式里的注释带右花括号", code: 's = f"{\n    a  # 真一 }\n}"\n# 真二\n', expected: ["# 真一 }", "# 真二"] },
    { label: "三引号格式串表达式里的注释带单引号", code: 's = f"""{\n    a  # it\'s\n}"""\n# 真二\n', expected: ["# it's", "# 真二"] },
    { label: "格式说明里带单引号", code: "p = f\"{x:'>10}\"\n# 真注释\n", expected: ["# 真注释"] },
  ])("$label", ({ code, expected }) => {
    expect(textsOf("tools/a.py", code)).toEqual(expected);
  });
});

describe("CSS 括号里的注释与没写完的样式", () => {
  it.each([
    { label: "calc 里的真注释", code: ".a { width: calc(100% /* 真 */ - 10px); }\n", expected: ["/* 真 */"] },
    { label: "没闭合的注释算到文件末尾", code: ".a {}\n/* 没闭合", expected: ["/* 没闭合"] },
    { label: "没闭合的字符串不让检查崩掉", code: '/* 真 */\n.a { content: "x\n', expected: ["/* 真 */"] },
  ])("$label", ({ code, expected }) => {
    expect(textsOf("src/a.css", code)).toEqual(expected);
  });
});

describe("外部网址不许误放", () => {
  it.each([
    "（https://github.com/ng-organization/orca-board）",
    "https://github.com/ng-organization/orca-board：说明",
    "https://github.com/ng-organization/orca-board！",
    "https://github.com/ng-organization/orca-board.git",
    "https://www.github.com/ng-organization/orca-board/issues/1",
    "https://api.github.com/repos/ng-organization/orca-board/issues/1",
    "https://...",
    "http://（待补）",
    "必须以 https://<domain> 开头",
    `${sg("(#0)")} https://example.com`,
  ])("%s 照拦", (body) => {
    expect(checkFileComments("src/a.ts", `// ${body}\nexport const a = 1;\n`)).toHaveLength(1);
  });

  it("名字只是开头相同的别家仓库仍算外部网址", () => {
    const code = "// https://github.com/ng-organization/orca-board-tools/issues/1\nexport const a = 1;\n";
    expect(checkFileComments("src/a.ts", code)).toEqual([]);
  });
});

describe("工具标记只在那个工具真会读的文件里放行", () => {
  it.each([
    ["src/a.css", "/* @ts-expect-error 普通说明 */\n"],
    ["tools/a.py", "# eslint-disable 普通说明\n"],
    ["tools/a.sh", "# @vitest-environment 普通说明\n"],
    ["src/a.ts", "/**\n * 普通说明\n * @type {X}\n */\nexport const a = 1;\n"],
  ])("%s 里写了也没有工具读的标记照拦：%j", (file, code) => {
    expect(checkFileComments(file, code)).toHaveLength(1);
  });
});
