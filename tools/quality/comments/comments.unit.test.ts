import { describe, expect, it } from "vitest";
import { checkFileComments, extractComments } from "../check-comments.ts";
import { findTouchedSegments } from "./comment-diff.ts";
import { groupCommentSegments } from "./comment-rules.ts";

describe("多语言注释抽取边界", () => {
  it("CSS 选择器与声明值里的注释均被抽取，且偏移精确", () => {
    const code = "/* top */\n.a /* sel */ { color: /* val */ red /* end */; background: url(http://example.com/a/*b*/.png); }\n";
    const comments = extractComments("src/style.css", code);
    expect(comments.map((c) => c.text)).toEqual([
      "/* top */",
      "/* sel */",
      "/* val */",
      "/* end */",
    ]);
    for (const c of comments) {
      expect(code.slice(c.startOffset, c.endOffset)).toBe(c.text);
    }
  });

  it("YAML 流式列表、映射与普通值内 # 处理准确", () => {
    const code = [
      "a: foo#not-comment",
      "b: foo # real1",
      "c: [1, # real2",
      "    2]",
      "d: {k: # real3",
      "    v}",
      "",
    ].join("\n");
    const comments = extractComments(".github/workflows/x.yml", code);
    expect(comments.map((c) => c.text)).toEqual(["# real1", "# real2", "# real3"]);
    for (const c of comments) {
      expect(code.slice(c.startOffset, c.endOffset)).toBe(c.text);
    }
  });

  it("Shell 词中 #、算术展开与带引号 here-doc 同行行尾注释准确", () => {
    const code = [
      "#!/usr/bin/env bash",
      "echo foo#bar $((1 << 2))",
      "cat <<'EOF' # real-after-heredoc",
      "# fake-inside-heredoc",
      "EOF",
      'echo "$(',
      "  echo ok # real-in-subshell",
      ')"',
      "",
    ].join("\n");
    const comments = extractComments("tools/edge.sh", code);
    expect(comments.map((c) => c.text)).toEqual([
      "#!/usr/bin/env bash",
      "# real-after-heredoc",
      "# real-in-subshell",
    ]);
    for (const c of comments) {
      expect(code.slice(c.startOffset, c.endOffset)).toBe(c.text);
    }
  });

  it("Python raw 字符串、f-string 与标识符紧邻字符串准确", () => {
    const code = [
      "#!/usr/bin/env python3",
      'a = r"# raw not comment"',
      'b = f"{a} # fstring not comment"',
      'c = rf"""',
      "# multiline raw fstring",
      '"""',
      "x = 1 # real-py",
      "",
    ].join("\n");
    const comments = extractComments("tools/edge.py", code);
    expect(comments.map((c) => c.text)).toEqual(["#!/usr/bin/env python3", "# real-py"]);
    for (const c of comments) {
      expect(code.slice(c.startOffset, c.endOffset)).toBe(c.text);
    }
  });

  it("TS/JS 开头 shebang 与空文件尾注释均被抽取", () => {
    const code = "#!/usr/bin/env node\nconst x = 1;\n// trailing-eof\n";
    const comments = extractComments("tools/bin.mjs", code);
    expect(comments.map((c) => c.text)).toEqual(["#!/usr/bin/env node", "// trailing-eof"]);
  });
});

describe("注释段切分与增量比对", () => {
  it("工具标记注释不吞并紧邻的普通整行注释", () => {
    const code = "// @vitest-environment happy-dom\n// 普通注释\nexport const x = 1;\n";
    const violations = checkFileComments("src/a.test.ts", code);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(2);
  });

  it("新增与旧注释相同的普通注释也会被识别为新加段", () => {
    const oldCode = "// todo\nexport const a = 1;\n";
    const newCode = "// todo\nexport const a = 1;\n// todo\n";
    const oldSegs = groupCommentSegments("src/a.ts", oldCode, extractComments("src/a.ts", oldCode));
    const newSegs = groupCommentSegments("src/a.ts", newCode, extractComments("src/a.ts", newCode));
    const touched = findTouchedSegments(oldSegs, newSegs);
    expect(touched).toHaveLength(1);
    expect(touched[0]?.startLine).toBe(3);
  });

  it("旧注释段原样保留、仅代码改动时无新增段", () => {
    const oldCode = "// 老注释\nexport const a = 1;\n";
    const newCode = "// 老注释\nexport const a = 2;\n";
    const oldSegs = groupCommentSegments("src/a.ts", oldCode, extractComments("src/a.ts", oldCode));
    const newSegs = groupCommentSegments("src/a.ts", newCode, extractComments("src/a.ts", newCode));
    expect(findTouchedSegments(oldSegs, newSegs)).toEqual([]);
  });

  it("多行工具标记注释内含非法字样不放行", () => {
    const code = `/** @public ${["STOP", "GAP", "(#0)"].join("")} */\nexport const x = 1;\n`;
    expect(checkFileComments("src/bad.ts", code)).toHaveLength(1);
  });
});

describe("IPv4-mapped IPv6、边界地址与方括号截取", () => {
  it.each([
    "http://[::ffff:127.0.0.1]/api",
    "http://[::ffff:192.168.1.10]/api",
    "http://[::ffff:10.0.0.1]/api",
    "http://[::ffff:172.16.0.1]/api",
    "http://[::ffff:169.254.1.1]/api",
    "http://[::ffff:0.0.0.0]/api",
    "http://[febf::1]/",
    "http://[fdff::1]/",
  ])("判违规：%s", (url) => {
    expect(checkFileComments("src/ip.ts", `// ${url}\nexport const x = 1;\n`)).toHaveLength(1);
  });

  it.each([
    "http://[::ffff:8.8.8.8]/",
    "http://[fec0::1]/",
    "http://[fe7f::1]/",
    "http://[fbff::1]/",
    "http://[fe00::1]/",
    "https://vitest.dev./guide/",
    "[http://[2001:db8::1]/]",
  ])("放行：%s", (text) => {
    expect(checkFileComments("src/ip.ts", `// ${text}\nexport const x = 1;\n`)).toEqual([]);
  });
});
