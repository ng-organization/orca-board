import { describe, expect, it } from "vitest";
import { scanLineForStopgaps } from "../check-stopgap.ts";
import {
  TOOL_COMMENT_MARKERS,
  checkFileComments,
  extractComments,
} from "../check-comments.ts";
import { expectActionableViolation, sg } from "./comments.acceptance-test-fixture.ts";

interface MarkerCase {
  readonly id: string;
  readonly validFile: string;
  readonly validCode: string;
  readonly invalidFile: string;
  readonly invalidCode: string;
  readonly invalidLine: number;
}

const PINNED_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";

const MARKER_CASES: readonly MarkerCase[] = [
  {
    id: "@vitest-environment",
    validFile: "src/view.test.tsx",
    validCode: "// @vitest-environment happy-dom\nexport const ok = 1;\n",
    invalidFile: "src/view.test.tsx",
    invalidCode: "// vitest-environment happy-dom\nexport const ok = 1;\n",
    invalidLine: 1,
  },
  {
    id: "stopgap",
    validFile: "src/workaround.ts",
    validCode: `// ${sg("(#123)")} 保留说明原因\nexport const ok = 1;\n`,
    invalidFile: "src/workaround.ts",
    invalidCode: `// ${sg("(#0)")}\nexport const ok = 1;\n`,
    invalidLine: 1,
  },
  {
    id: "triple-slash-reference",
    validFile: "src/env.ts",
    validCode: '/// <reference types="vite/client" />\nexport const ok = 1;\n',
    invalidFile: "src/env.ts",
    invalidCode: "// <reference types=\"vite/client\" />\nexport const ok = 1;\n",
    invalidLine: 1,
  },
  {
    id: "shellcheck",
    validFile: "tools/run.sh",
    validCode: "#!/usr/bin/env bash\n# shellcheck source=common.sh\n# shellcheck disable=SC2034 原因\necho ok\n",
    invalidFile: "tools/run.sh",
    invalidCode: "#!/usr/bin/env bash\n# shell-check disable=SC2034\necho ok\n",
    invalidLine: 2,
  },
  {
    id: "gitleaks-allow",
    validFile: "tools/demo.sh",
    validCode: "#!/usr/bin/env bash\necho demo # gitleaks:allow 假密钥示例\n",
    invalidFile: "tools/demo.sh",
    invalidCode: "#!/usr/bin/env bash\necho demo # gitleaks allow\n",
    invalidLine: 2,
  },
  {
    id: "v8-ignore",
    validFile: "src/cov.ts",
    validCode: "/* v8 ignore next -- 不可达平台分支 */\nexport const ok = 1;\n",
    invalidFile: "src/cov.ts",
    invalidCode: "/* v8 skip next */\nexport const ok = 1;\n",
    invalidLine: 1,
  },
  {
    id: "vite-ignore",
    validFile: "src/load.ts",
    validCode: "export const load = (p: string) => import(/* @vite-ignore */ p);\n",
    invalidFile: "src/load.ts",
    invalidCode: "export const load = (p: string) => import(/* vite-ignore */ p);\n",
    invalidLine: 1,
  },
  {
    id: "eslint-disable",
    validFile: "src/log.ts",
    validCode: [
      "// eslint-disable-next-line no-console -- 调试输出",
      "console.log(1);",
      "console.log(2); // eslint-disable-line no-console",
      "/* eslint-disable no-console */",
      "console.log(3);",
    ].join("\n"),
    invalidFile: "src/log.ts",
    invalidCode: "// eslint ignore no-console\nconsole.log(1);\n",
    invalidLine: 1,
  },
  {
    id: "ts-expect-error",
    validFile: "src/types.ts",
    validCode: "// @ts-expect-error 验证非法入参报错\nexport const bad: number = 'x';\n",
    invalidFile: "src/types.ts",
    invalidCode: "// ts-expect-error 验证非法入参报错\nexport const bad: number = 'x';\n",
    invalidLine: 1,
  },
  {
    id: "shebang",
    validFile: ".githooks/pre-commit",
    validCode: "#!/usr/bin/env bash\nset -euo pipefail\n",
    invalidFile: ".githooks/pre-commit",
    invalidCode: "set -euo pipefail\n#!/usr/bin/env bash\n",
    invalidLine: 2,
  },
  {
    id: "workflow-pinned-action-version",
    validFile: ".github/workflows/ci.yml",
    validCode: `steps:\n  - uses: actions/checkout@${PINNED_SHA} # v7.0.1\n`,
    invalidFile: ".github/workflows/ci.yml",
    invalidCode: "steps:\n  - uses: actions/checkout@v7 # v7.0.1\n",
    invalidLine: 2,
  },
  {
    id: "@reads-real-docs",
    validFile: "tools/sample.test.ts",
    validCode: "// @reads-real-docs: 子进程读取真实文档\nexport const ok = 1;\n",
    invalidFile: "tools/sample.test.ts",
    invalidCode: "// @reads-real-docs:\nexport const ok = 1;\n",
    invalidLine: 1,
  },
  {
    id: "jsdoc-public",
    validFile: "src/part.ts",
    validCode: "/** @public Only migration files import it. */\nexport const ok = 1;\n",
    invalidFile: "src/part.ts",
    invalidCode: "/** Only migration files import it. */\nexport const ok = 1;\n",
    invalidLine: 1,
  },
  {
    id: "jsdoc-type",
    validFile: ".dependency-cruiser.mjs",
    validCode: '/** @type {import("dependency-cruiser").IConfiguration} */\nexport default {};\n',
    invalidFile: ".dependency-cruiser.mjs",
    invalidCode: '/** {import("dependency-cruiser").IConfiguration} */\nexport default {};\n',
    invalidLine: 1,
  },
];

describe("工具标记名单（单一来源，每一种各一条）", () => {
  it("导出的标记名单非空、无重名，并覆盖全部已核对标记", () => {
    const ids = TOOL_COMMENT_MARKERS.map((rule) => rule.id);
    expect(ids.length).toBeGreaterThanOrEqual(MARKER_CASES.length);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(MARKER_CASES)("$id：合法写法（含后面原因）通过，错误写法被拦", ({ validFile, validCode, invalidFile, invalidCode, invalidLine }) => {
    expect(checkFileComments(validFile, validCode)).toEqual([]);
    const bad = checkFileComments(invalidFile, invalidCode);
    expect(bad.length).toBeGreaterThan(0);
    expectActionableViolation(bad[0], invalidFile, invalidLine);
  });
});

describe("与 check-stopgap 认法一致", () => {
  it.each([
    { comment: `// ${sg("(#1)")}`, expectValid: true },
    { comment: `// ${sg("(#42)")} 等长期做法就位`, expectValid: true },
    { comment: `// ${sg("()")}`, expectValid: false },
    { comment: `// ${sg("(#0)")}`, expectValid: false },
    { comment: `// ${sg("(#01)")}`, expectValid: false },
    { comment: `// ${sg(" (#12)")}`, expectValid: false },
    { comment: `// ${sg(" #12")}`, expectValid: false },
    { comment: `// ${["stop", "gap", "(#12)"].join("")}`, expectValid: false },
    { comment: `// MY${sg("(#12)")}`, expectValid: false },
    { comment: `// ${sg("(#12)")} ${sg("(#0)")}`, expectValid: false },
  ])("$comment 的放行判定与 scanLineForStopgaps 一致", ({ comment, expectValid }) => {
    const scanned = scanLineForStopgaps("src/a.ts", 1, comment);
    const stopgapAllows = scanned.markers.length > 0 && scanned.violations.length === 0;
    expect(stopgapAllows).toBe(expectValid);
    const result = checkFileComments("src/a.ts", `${comment}\nexport const x = 1;\n`);
    expect(result.length === 0).toBe(expectValid);
  });
});

describe("外部网址、本仓库地址、单号与版权注释", () => {
  it.each([
    ["src/a.ts", "// https://nodejs.org/api/fs.html\nexport const a = 1;\n"],
    ["src/a.ts", "// 原因见 https://github.com/nodejs/node/issues/12345\nexport const a = 1;\n"],
    ["src/a.ts", "// https://developer.mozilla.org/en-US/docs/Web/HTTP\nexport const a = 1;\n"],
    ["src/a.tsx", "export const A = () => <div>{/* https://react.dev/learn */}</div>;\n"],
    ["src/a.css", "/* https://drafts.csswg.org/css-color/ */\n.a { color: red; }\n"],
    ["tools/a.sh", "#!/usr/bin/env bash\n# https://www.gnu.org/software/bash/manual/\necho ok\n"],
    [".githooks/pre-push", "#!/usr/bin/env bash\n# https://git-scm.com/docs/githooks\necho ok\n"],
    [".github/workflows/ci.yml", "# https://docs.github.com/en/actions\nname: ci\n"],
    ["tools/a.py", "#!/usr/bin/env python3\n# https://docs.python.org/3/\npass\n"],
    [
      "src/drawer.tsx",
      "// Adapted from https://github.com/shadcn-ui/ui/blob/e6e247e/apps/v4/registry/bases/base/ui/drawer.tsx (MIT, Copyright (c) 2023 shadcn); modified.\nexport const D = () => null;\n",
    ],
  ])("带外部网址通过：%s", (file, code) => {
    expect(checkFileComments(file, code)).toEqual([]);
  });

  it.each([
    { label: "普通注释", file: "src/a.ts", code: "// 这里先这样写\nexport const a = 1;\n", line: 1 },
    { label: "本仓库 issue 网址", file: "src/a.ts", code: "// https://github.com/ng-organization/orca-board/issues/2026\nexport const a = 1;\n", line: 1 },
    { label: "本仓库 blob 网址", file: "src/a.ts", code: "// https://github.com/ng-organization/orca-board/blob/main/docs/decisions.md\nexport const a = 1;\n", line: 1 },
    { label: "本仓库网址大小写混写", file: "src/a.ts", code: "// https://github.com/NG-Organization/Orca-Board/pull/1\nexport const a = 1;\n", line: 1 },
    { label: "本仓库 raw 网址", file: "src/a.ts", code: "// https://raw.githubusercontent.com/ng-organization/orca-board/main/README.md\nexport const a = 1;\n", line: 1 },
    { label: "只写自己单号", file: "src/a.ts", code: "// 见 #2026\nexport const a = 1;\n", line: 1 },
    { label: "只写决定号", file: "src/a.ts", code: "// 照决定第 84 条\nexport const a = 1;\n", line: 1 },
    { label: "只写 ADR 号", file: "src/a.ts", code: "// 见 ADR 0004\nexport const a = 1;\n", line: 1 },
    { label: "无网址的 Adapted from", file: "src/drawer.tsx", code: "// Adapted from shadcn-ui/ui drawer.tsx (MIT, Copyright (c) 2023 shadcn); modified.\nexport const D = () => null;\n", line: 1 },
    { label: "JSX 普通注释", file: "src/a.tsx", code: "export const A = () => (\n  <div>\n    {/* 普通 JSX 注释 */}\n  </div>\n);\n", line: 3 },
    { label: "CSS 普通注释", file: "src/a.css", code: ".a { color: red; }\n/* 普通样式注释 */\n", line: 2 },
    { label: "Shell 普通注释", file: "tools/a.sh", code: "#!/usr/bin/env bash\n# 普通脚本注释\necho ok\n", line: 2 },
    { label: "YAML 普通注释", file: ".github/workflows/ci.yml", code: "name: ci\n# 普通工作流注释\n", line: 2 },
    { label: "Python 普通注释", file: "tools/a.py", code: "#!/usr/bin/env python3\n# 普通 py 注释\npass\n", line: 2 },
    { label: "workflow 非 pinned action 注释", file: ".github/workflows/ci.yml", code: "steps:\n  - uses: actions/checkout@main # v7.0.1\n", line: 2 },
    { label: "workflow 普通行带版本号注释", file: ".github/workflows/ci.yml", code: "name: ci # v7.0.1\n", line: 1 },
  ])("$label被拦并写明位置与怎么改", ({ file, code, line }) => {
    const violations = checkFileComments(file, code);
    expect(violations).toHaveLength(1);
    expectActionableViolation(violations[0], file, line);
  });

  it("连续多行整行注释算一段：只报一条", () => {
    const code = [
      "// 第一行旧说明",
      "// 第二行旧说明",
      "// 第三行旧说明",
      "export const a = 1;",
    ].join("\n");
    const violations = checkFileComments("src/block.ts", code);
    expect(violations).toHaveLength(1);
    expectActionableViolation(violations[0], "src/block.ts", 1);
  });

  it("两段之间有空行则分别算段", () => {
    const code = [
      "// 第一段",
      "",
      "// 第二段",
      "export const a = 1;",
    ].join("\n");
    const violations = checkFileComments("src/two.ts", code);
    expect(violations.map((v) => v.line)).toEqual([1, 3]);
  });

  it("多行块注释算一段：含外部网址则整段通过", () => {
    const ok = [
      "/*",
      " * 说明原因",
      " * https://nodejs.org/api/stream.html",
      " */",
      "export const a = 1;",
    ].join("\n");
    expect(checkFileComments("src/multi.ts", ok)).toEqual([]);
  });
});

describe("语言解析器抽成一份：假注释不算，真注释偏移准确", () => {
  it.each([
    {
      label: "TS 字符串、模板字符串、正则与除法",
      file: "src/tricky.ts",
      code: [
        'export const s1 = "// not a comment";',
        'export const s2 = "/* not a comment */";',
        "export const s3 = 'https://example.com';",
        "export const t1 = `// not a comment`;",
        "export const t2 = `line1\n/* not a comment */\n${s1} // still template`;",
        "export const r1 = /\\/\\/not-a-comment/;",
        "export const r2 = /\\/\\*not-a-comment\\*\\//;",
        "export const d = 10 / 2 + 6 / 3;",
      ].join("\n"),
    },
    {
      label: "JSX 文本里的双斜线和网址",
      file: "src/tricky.tsx",
      code: "export const C = () => <div>http://example.com // 并非注释 /* 也非 */</div>;\n",
    },
    {
      label: "CSS url() 和字符串属性值",
      file: "src/tricky.css",
      code: [
        ".a { background: url(http://example.com/a.png); }",
        '.b { background: url("https://example.com/a/*b*/.png"); }',
        ".c { background: url('/* not comment */'); }",
        '.d::before { content: "/* not a comment */"; }',
      ].join("\n"),
    },
    {
      label: "Shell 引号、变量长度与 here-doc",
      file: "tools/tricky.sh",
      code: [
        "#!/usr/bin/env bash",
        "echo '# not a comment'",
        'echo "# not a comment"',
        'echo "${#HOME}" "${VAR#prefix}" "${VAR##prefix}"',
        "cat <<'EOF'",
        "# not a comment in single-quoted heredoc",
        "EOF",
        "cat <<EOF",
        "# not a comment in unquoted heredoc",
        "EOF",
        "cat <<-INDENT",
        "\t# not a comment in indented heredoc",
        "INDENT",
      ].join("\n"),
    },
    {
      label: "Python 引号与三引号字符串",
      file: "tools/tricky.py",
      code: [
        "#!/usr/bin/env python3",
        'a = "# not a comment"',
        "b = '# not a comment'",
        'c = """',
        "# not a comment",
        '"""',
        "d = '''",
        "# not a comment",
        "'''",
      ].join("\n"),
    },
    {
      label: "YAML 引号与多行字符串块",
      file: ".github/workflows/tricky.yml",
      code: [
        "name: tricky",
        "steps:",
        '  - run: "echo # not a comment"',
        "  - run: 'echo # not a comment'",
        "  - run: |",
        "      echo ok",
        "      # shell text inside yaml block scalar",
      ].join("\n"),
    },
  ])("$label 里长得像注释的不算违规", ({ file, code }) => {
    expect(checkFileComments(file, code)).toEqual([]);
  });

  it("extractComments 只抽真注释且起止偏移与原文精确对应", () => {
    const code = 'const s = "// fake"; // real\n/* block */\n';
    const comments = extractComments("src/exact.ts", code);
    expect(comments).toHaveLength(2);
    for (const c of comments) {
      expect(code.slice(c.startOffset, c.endOffset)).toBe(c.text);
    }
    expect(comments[0]).toMatchObject({ text: "// real", startLine: 1, endLine: 1 });
    expect(comments[1]).toMatchObject({ text: "/* block */", startLine: 2, endLine: 2 });
  });

  it("extractComments 跳过 JS 字符串和正则但抓出其后的真注释", () => {
    const code = "export const re = /\\/\\/fake/; // trailing\n";
    const comments = extractComments("src/after-regex.js", code);
    expect(comments.map((c) => c.text)).toEqual(["// trailing"]);
  });

  it.each([
    {
      file: "src/a.css",
      code: '.a { background: url("/* fake */"); } /* real */\n',
      expected: ["/* real */"],
    },
    {
      file: "tools/a.sh",
      code: "cat <<'EOF'\n# fake\nEOF\necho ok # real\n",
      expected: ["# real"],
    },
    {
      file: "tools/a.py",
      code: 's = """\n# fake\n"""\n# real\n',
      expected: ["# real"],
    },
    {
      file: ".github/workflows/a.yml",
      code: 'run: "echo # fake"\n# real\n',
      expected: ["# real"],
    },
  ])("extractComments 在 $file 里只抽真注释且偏移精确", ({ file, code, expected }) => {
    const comments = extractComments(file, code);
    expect(comments.map((c) => c.text)).toEqual(expected);
    for (const c of comments) {
      expect(code.slice(c.startOffset, c.endOffset)).toBe(c.text);
    }
  });
});
