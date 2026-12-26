import { describe, expect, it } from "vitest";
import { checkFileComments, extractComments } from "../check-comments.ts";

const textsOf = (file: string, code: string): readonly string[] =>
  extractComments(file, code).map((comment) => comment.text);

describe("文件末尾是文档注释时，末尾这一片注释都不漏", () => {
  it.each([
    { label: "只有一段文档注释", code: "/** 只有注释 */\n", expected: ["/** 只有注释 */"] },
    { label: "代码后面跟文档注释", code: "export const a = 1;\n/** 末尾 */\n", expected: ["/** 末尾 */"] },
    {
      label: "文档注释前后还有普通注释",
      code: "export const a = 1;\n// 前\n/** 末尾 */\n// 后\n",
      expected: ["// 前", "/** 末尾 */", "// 后"],
    },
  ])("$label", ({ code, expected }) => {
    expect(textsOf("src/a.ts", code)).toEqual(expected);
  });
});

describe("Shell 的真注释不漏，也不吞掉后面的", () => {
  it.each([
    { label: "条件式里换行前的注释带单引号", code: "[[ a && # it's\n b ]]\n", expected: ["# it's"] },
    { label: "子壳收尾括号后紧跟注释", code: "(echo a)# 紧跟\n", expected: ["# 紧跟"] },
    { label: "case 分支括号后紧跟带单引号的注释", code: "case a in a)# it's\n:;; esac\n", expected: ["# it's"] },
    { label: "双引号里替换单引号括起来的双引号", code: "echo \"${x//'\"'/y}\"\n", expected: [] },
    { label: "两层括号是子壳套子壳，不是算术", code: "((echo a # 里面\n); echo b)\n", expected: ["# 里面"] },
    { label: "双引号里去掉单引号括起来的双引号", code: "echo \"${x#'\"'}\"\n", expected: [] },
  ])("$label", ({ code, expected }) => {
    expect(textsOf("tools/a.sh", `${code}# 后面\necho ok # 行尾\n`)).toEqual([...expected, "# 后面", "# 行尾"]);
  });
});

describe("Python 字符串的边界", () => {
  it.each([
    { label: "原始字符串里的反斜线加引号不收尾", code: 'p = r"a\\" # 假"\n# 真\n', expected: ["# 真"] },
    { label: "格式说明带单引号，同一行后面的真注释照抽", code: "p = f\"{x:'>10}\"  # 真\n", expected: ["# 真"] },
  ])("$label", ({ code, expected }) => {
    expect(textsOf("tools/a.py", code)).toEqual(expected);
  });
});

it("网址里主机名还是变量占位的照拦", () => {
  expect(checkFileComments("src/a.ts", "// https://${host}/x\nexport const a = 1;\n")).toHaveLength(1);
});
