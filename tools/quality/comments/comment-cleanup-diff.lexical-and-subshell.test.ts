import { describe, expect, it } from "vitest";
import { diffFileCommentCleanup } from "./comment-cleanup-diff.ts";

describe("TSX 含兄弟文本节点时删除 JSX 注释不应误报词法粘连", () => {
  it.each([
    {
      label: "多行兄弟文本之间删除整行 JSX 注释",
      oldContent: [
        "export const View = () => (",
        "  <div>",
        "    Hello",
        "    {/* old jsx note */}",
        "    world",
        "  </div>",
        ");",
        "",
      ].join("\n"),
      newContent: [
        "export const View = () => (",
        "  <div>",
        "    Hello",
        "    world",
        "  </div>",
        ");",
        "",
      ].join("\n"),
    },
    {
      label: "文本节点后紧跟整行 JSX 注释再闭合标签",
      oldContent: [
        "export const View = () => (",
        "  <div>",
        "    Hello",
        "    {/* old jsx note */}",
        "  </div>",
        ");",
        "",
      ].join("\n"),
      newContent: [
        "export const View = () => (",
        "  <div>",
        "    Hello",
        "  </div>",
        ");",
        "",
      ].join("\n"),
    },
    {
      label: "同行兄弟文本之间删除内联 JSX 注释",
      oldContent: "export const View = () => <div>Hello {/* old */} world</div>;\n",
      newContent: "export const View = () => <div>Hello  world</div>;\n",
    },
  ])("合法删除 JSX 注释应通过：$label", async ({ oldContent, newContent }) => {
    const result = await diffFileCommentCleanup({
      filePath: "src/view.tsx",
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });
});

describe("行内块注释防粘连：完整词法上下文与连续相邻块注释", () => {
  it.each([
    {
      label: "TS 带空格双引号字符串后紧贴块注释直接删除",
      filePath: "src/str-dq.ts",
      oldContent: 'export const s = "hello world"/* old */.trim();\n',
      newContent: 'export const s = "hello world".trim();\n',
    },
    {
      label: "TS 带空格单引号字符串后紧贴块注释直接删除",
      filePath: "src/str-sq.ts",
      oldContent: "export const s = 'hello world'/* old */.trim();\n",
      newContent: "export const s = 'hello world'.trim();\n",
    },
    {
      label: "TS 带空格模板字符串后紧贴块注释直接删除",
      filePath: "src/str-tpl.ts",
      oldContent: "export const s = `hello world`/* old */.trim();\n",
      newContent: "export const s = `hello world`.trim();\n",
    },
    {
      label: "CSS 带空格字符串值后紧贴块注释直接删除",
      filePath: "src/content.css",
      oldContent: '.a::after { content: "hello world"/* old */; }\n',
      newContent: '.a::after { content: "hello world"; }\n',
    },
    {
      label: "TS 连续相邻紧贴块注释删除后补单个空格防粘连",
      filePath: "src/adj-comments.ts",
      oldContent: "export function f(): number { return/* c1 *//* c2 */1; }\n",
      newContent: "export function f(): number { return 1; }\n",
    },
    {
      label: "CSS 连续相邻紧贴块注释删除后补单个空格防粘连",
      filePath: "src/adj-comments.css",
      oldContent: ".card { border: 1px/*a*//*b*/solid red; }\n",
      newContent: ".card { border: 1px solid red; }\n",
    },
  ])("合法清理行内块注释应通过：$label", async ({ filePath, oldContent, newContent }) => {
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });
});

describe("shell 与工作流 run: 嵌套子 shell 不得误判为算术上下文", () => {
  it("工作流 run: | 中嵌套子 shell ((cmd1); cat <<'EOF') 内不得放过删除 here-doc 正文 # 行", async () => {
    const result = await diffFileCommentCleanup({
      filePath: ".github/workflows/subshell-hd.yml",
      oldContent: [
        "jobs:",
        "  check:",
        "    steps:",
        "      - run: |",
        "          ( ((true); cat <<'EOF'))",
        "          # heredoc payload line",
        "          body",
        "          EOF",
        "",
      ].join("\n"),
      newContent: [
        "jobs:",
        "  check:",
        "    steps:",
        "      - run: |",
        "          ( ((true); cat <<'EOF'))",
        "          body",
        "          EOF",
        "",
      ].join("\n"),
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("普通嵌套子 shell ((cmd1); cmd2) 不应卡死状态机误拦后续合法整行注释删除", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "tools/subshell-ok.sh",
      oldContent: [
        "#!/usr/bin/env bash",
        "((true); echo ok)",
        "# removable comment after nested subshell",
        "echo done",
        "",
      ].join("\n"),
      newContent: [
        "#!/usr/bin/env bash",
        "((true); echo ok)",
        "echo done",
        "",
      ].join("\n"),
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });
});

describe("YAML 锚点别名跨路径共享步骤对象时的值核对", () => {
  it("将含 run: | 的步骤锚点复用到非步骤字段时删脚本注释改变非步骤值必须报错", async () => {
    const result = await diffFileCommentCleanup({
      filePath: ".github/workflows/shared-anchor.yml",
      oldContent: [
        "jobs:",
        "  a:",
        "    steps:",
        "      - &shared_step",
        "        run: |",
        "          # comment inside script",
        "          echo ok",
        "  b:",
        "    metadata: *shared_step",
        "",
      ].join("\n"),
      newContent: [
        "jobs:",
        "  a:",
        "    steps:",
        "      - &shared_step",
        "        run: |",
        "          echo ok",
        "  b:",
        "    metadata: *shared_step",
        "",
      ].join("\n"),
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });
});
