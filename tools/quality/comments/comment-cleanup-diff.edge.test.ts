import { describe, expect, it } from "vitest";
import { diffFileCommentCleanup } from "./comment-cleanup-diff.ts";

describe("通用比对：词法粘连、注释移位与模板字符串尾随空白", () => {
  it.each([
    {
      label: "TS 删除块注释使关键字与字面量粘连",
      filePath: "src/lex-return.ts",
      oldContent: "export function f(): number { return/* old */1; }\n",
      newContent: "export function f(): number { return1; }\n",
    },
    {
      label: "TS 删除块注释使两个减号粘连成自减运算符",
      filePath: "src/lex-minus.ts",
      oldContent: "export const value = 1 -/* old */- 2;\n",
      newContent: "export const value = 1 -- 2;\n",
    },
    {
      label: "CSS 删除块注释使长度单位与关键字粘连",
      filePath: "src/lex.css",
      oldContent: ".card { border: 1px/* old */solid red; }\n",
      newContent: ".card { border: 1pxsolid red; }\n",
    },
    {
      label: "TS 将保留的整行工具标记注释跨代码行搬家",
      filePath: "src/move-line.ts",
      oldContent: "// @ts-expect-error\nexport const a = 1;\nexport const b = 2;\n",
      newContent: "export const a = 1;\n// @ts-expect-error\nexport const b = 2;\n",
    },
    {
      label: "TS 将保留的外部网址行尾注释移到下一行代码上",
      filePath: "src/move-trailing.ts",
      oldContent: "export const a = 1; // https://nodejs.org/api/fs.html\nexport const b = 2;\n",
      newContent: "export const a = 1;\nexport const b = 2; // https://nodejs.org/api/fs.html\n",
    },
    {
      label: "TS 前置块注释与跨行模板字符串同行时误删字符串尾随空格",
      filePath: "src/tpl-trim.ts",
      oldContent: "export const s = /* old */ `line1   \nline2`;\n",
      newContent: "export const s =  `line1\nline2`;\n",
    },
  ])("必须拒绝破坏词法或移位的改动：$label", async ({ filePath, oldContent, newContent }) => {
    const result = await diffFileCommentCleanup({ filePath, oldContent, newContent });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("TS 前置块注释与跨行模板字符串同行时保留字符串尾随空格应通过", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "src/tpl-keep.ts",
      oldContent: "export const s = /* old */ `line1   \nline2`;\n",
      newContent: "export const s =  `line1   \nline2`;\n",
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });
});

describe("shell 与工作流 run: 严格核对边角防绕过", () => {
  it.each([
    {
      label: ".sh 反斜杠转义空格后的 # 参数字面量被截断成续行",
      filePath: "tools/escaped-space.sh",
      oldContent: "#!/usr/bin/env bash\necho foo\\ #bar\necho next\n",
      newContent: "#!/usr/bin/env bash\necho foo\\\necho next\n",
    },
    {
      label: "workflow run: | 反斜杠转义空格后的 # 参数字面量被截断",
      filePath: ".github/workflows/escaped-space.yml",
      oldContent: "jobs:\n  c:\n    steps:\n      - run: |\n          echo foo\\ #bar\n          echo next\n",
      newContent: "jobs:\n  c:\n    steps:\n      - run: |\n          echo foo\\\n          echo next\n",
    },
    {
      label: ".sh 同行 [[ =~ ^([^ #]+) ]] 后紧跟 here-doc 时误删正文 # 行",
      filePath: "tools/inline-hd.sh",
      oldContent:
        "#!/usr/bin/env bash\nif [[ $line =~ ^([^ #]+) ]]; then cat <<'EOF'\n# inside heredoc\nbody\nEOF\nfi\n",
      newContent: "#!/usr/bin/env bash\nif [[ $line =~ ^([^ #]+) ]]; then cat <<'EOF'\nbody\nEOF\nfi\n",
    },
    {
      label: "workflow run: | 同行 [[ =~ ^([^ #]+) ]] 后紧跟 here-doc 时误删正文 # 行",
      filePath: ".github/workflows/inline-hd.yml",
      oldContent:
        "jobs:\n  c:\n    steps:\n      - run: |\n          if [[ $line =~ ^([^ #]+) ]]; then cat <<'EOF'\n          # inside heredoc\n          body\n          EOF\n          fi\n",
      newContent:
        "jobs:\n  c:\n    steps:\n      - run: |\n          if [[ $line =~ ^([^ #]+) ]]; then cat <<'EOF'\n          body\n          EOF\n          fi\n",
    },
    {
      label: ".sh 多行 [[ ... ]] 内结合 case 右括号抵消删除正则中 # 后半截",
      filePath: "tools/multiline-cond.sh",
      oldContent:
        "#!/usr/bin/env bash\nif [[\n  $(case $m in a) echo ok ;; esac) = ok && $line =~ (^| #tag)\n]]; then\n  echo hit\nfi\n",
      newContent:
        "#!/usr/bin/env bash\nif [[\n  $(case $m in a) echo ok ;; esac) = ok && $line =~ (^|\n]]; then\n  echo hit\nfi\n",
    },
    {
      label: ".sh 单行 [[ ... = ... ]] 配合 [[:space:]] 与 case 右括号删除通配 # 后半截",
      filePath: "tools/single-eq.sh",
      oldContent: "#!/usr/bin/env bash\ncase $x in x) [[ $line = @([[:space:]]| #b) ]] ;; esac\n",
      newContent: "#!/usr/bin/env bash\ncase $x in x) [[ $line = @([[:space:]]|\n",
    },
    {
      label: "workflow run: | 中 case 右括号抵消未闭合 $( 导致误删代码尾部",
      filePath: ".github/workflows/neg-paren.yml",
      oldContent: "jobs:\n  c:\n    steps:\n      - run: |\n          case $x in a) out=$(echo hi # note); esac\n",
      newContent: "jobs:\n  c:\n    steps:\n      - run: |\n          case $x in a) out=$(echo hi\n",
    },
    {
      label: "workflow run: | 中孤立右花括号抵消未闭合 ${ 导致误删参数展开尾部",
      filePath: ".github/workflows/neg-brace.yml",
      oldContent: "jobs:\n  c:\n    steps:\n      - run: |\n          echo } ${x:-a # b}\n",
      newContent: "jobs:\n  c:\n    steps:\n      - run: |\n          echo } ${x:-a\n",
    },
    {
      label: "workflow run: | 双引号内命令替换含带引号注释导致误删外层字符串 # 行",
      filePath: ".github/workflows/dq-cmdsub.yml",
      oldContent:
        'jobs:\n  c:\n    steps:\n      - run: |\n          msg="$(echo ok # "\n          )\n          # data line inside msg\n          "\n',
      newContent:
        'jobs:\n  c:\n    steps:\n      - run: |\n          msg="$(echo ok # "\n          )\n          "\n',
    },
    {
      label: "workflow run: | 跨行反引号内误删 # 数据行",
      filePath: ".github/workflows/backtick-multiline.yml",
      oldContent:
        'jobs:\n  c:\n    steps:\n      - run: |\n          out=`printf "%s" \\"hello\n          # data inside backtick\n          world\\"`\n',
      newContent:
        'jobs:\n  c:\n    steps:\n      - run: |\n          out=`printf "%s" \\"hello\n          world\\"`\n',
    },
    {
      label: "workflow run: | 截断改写保留的整行注释文本",
      filePath: ".github/workflows/partial-whole.yml",
      oldContent: "jobs:\n  c:\n    steps:\n      - run: |\n          # https://example.com/doc # extra\n          echo ok\n",
      newContent: "jobs:\n  c:\n    steps:\n      - run: |\n          # https://example.com/doc\n          echo ok\n",
    },
    {
      label: "workflow run: | 截断改写保留的行尾注释文本",
      filePath: ".github/workflows/partial-trailing.yml",
      oldContent: "jobs:\n  c:\n    steps:\n      - run: |\n          echo ok # https://example.com/doc # extra\n",
      newContent: "jobs:\n  c:\n    steps:\n      - run: |\n          echo ok # https://example.com/doc\n",
    },
  ])("必须拦截危险或越界删除：$label", async ({ filePath, oldContent, newContent }) => {
    const result = await diffFileCommentCleanup({ filePath, oldContent, newContent });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("算术左移 $(( 1 << 8 )) 与行尾偶数反斜杠不应误拦后续合法注释删除", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "tools/bitshift-ok.sh",
      oldContent: [
        "#!/usr/bin/env bash",
        "mask=$(( 1 << 8 ))",
        "# removable comment after bitshift",
        "echo foo\\\\ # removable after even backslashes",
        "",
      ].join("\n"),
      newContent: [
        "#!/usr/bin/env bash",
        "mask=$(( 1 << 8 ))",
        "echo foo\\\\",
        "",
      ].join("\n"),
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });
});

describe("YAML run: 放行边界与锚点别名健壮性", () => {
  it.each([
    {
      label: "工作流 steps[].with.run 字符串参数不是 shell 脚本步骤",
      filePath: ".github/workflows/action-input.yml",
      oldContent:
        "jobs:\n  c:\n    steps:\n      - uses: example/action@v1\n        with:\n          run: |\n            # markdown heading\n            text\n",
      newContent:
        "jobs:\n  c:\n    steps:\n      - uses: example/action@v1\n        with:\n          run: |\n            text\n",
    },
    {
      label: "普通非工作流 YAML 配置文件中的 steps.init.run 字符串值",
      filePath: "config/pipeline.yml",
      oldContent: "steps:\n  init:\n    run: |\n      # literal line\n      body\n",
      newContent: "steps:\n  init:\n    run: |\n      body\n",
    },
  ])("非步骤脚本段删掉字符串内 # 行必须报错：$label", async ({ filePath, oldContent, newContent }) => {
    const result = await diffFileCommentCleanup({ filePath, oldContent, newContent });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("含自引用锚点时删注释不栈溢出崩溃且通过", async () => {
    const cyclicBody = "node: &self\n  self: *self\n";
    const cyclicRes = await diffFileCommentCleanup({
      filePath: "config/cyclic.yml",
      oldContent: `# header\n${cyclicBody}`,
      newContent: cyclicBody,
    });
    expect(cyclicRes.ok).toBe(true);
  });

  it("含超过 100 次非循环别名引用时删注释不抛异常且通过", async () => {
    const manyAliases = [
      "defaults: &def",
      "  timeout: 30",
      "items:",
      ...Array.from({ length: 120 }, () => "  - *def"),
      "",
    ].join("\n");
    const manyRes = await diffFileCommentCleanup({
      filePath: "config/many-aliases.yml",
      oldContent: `# top note\n${manyAliases}`,
      newContent: manyAliases,
    });
    expect(manyRes.ok).toBe(true);
  });
});
