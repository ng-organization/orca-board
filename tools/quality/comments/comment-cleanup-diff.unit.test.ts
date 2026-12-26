import { describe, expect, it } from "vitest";
import { diffFileCommentCleanup } from "./comment-cleanup-diff.ts";
import { validateShellCommentCleanup } from "./comment-cleanup-shell.ts";
import { verifyYamlCleanup } from "./comment-cleanup-verify.ts";

describe("validateShellCommentCleanup", () => {
  it("允许删掉普通整行注释与带空白分隔的安全行尾注释", () => {
    const result = validateShellCommentCleanup({
      filePath: "tools/ok.sh",
      oldContent: [
        "#!/usr/bin/env bash",
        "# top comment",
        'echo "a # b" # trailing',
        'echo "\\\\" # escaped quote',
        "",
      ].join("\n"),
      newContent: [
        "#!/usr/bin/env bash",
        'echo "a # b"',
        'echo "\\\\"',
        "",
      ].join("\n"),
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.edits).toHaveLength(3);
  });

  it("拒绝删除首行 shebang 与非注释整行", () => {
    const shebangRes = validateShellCommentCleanup({
      filePath: "tools/a.sh",
      oldContent: "#!/usr/bin/env bash\necho ok\n",
      newContent: "echo ok\n",
    });
    expect(shebangRes.ok).toBe(false);
    expect(shebangRes.issues[0]?.line).toBe(1);

    const codeLineRes = validateShellCommentCleanup({
      filePath: "tools/a.sh",
      oldContent: "echo ok\necho keep\n",
      newContent: "echo keep\n",
    });
    expect(codeLineRes.ok).toBe(false);
    expect(codeLineRes.issues[0]?.line).toBe(1);
  });

  it("拒绝删除反斜杠续行内的 # 整行与无空白分隔的 #", () => {
    const contRes = validateShellCommentCleanup({
      filePath: "tools/cont.sh",
      oldContent: "echo hello \\\n# continuation\nworld\n",
      newContent: "echo hello \\\nworld\n",
    });
    expect(contRes.ok).toBe(false);
    expect(contRes.issues[0]?.line).toBe(2);

    const gluedHashRes = validateShellCommentCleanup({
      filePath: "tools/glued.sh",
      oldContent: "echo ok#keep\n",
      newContent: "echo ok\n",
    });
    expect(gluedHashRes.ok).toBe(false);
    expect(gluedHashRes.issues[0]?.line).toBe(1);
  });

  it("拒绝行尾出现反引号或新增行", () => {
    const btRes = validateShellCommentCleanup({
      filePath: "tools/bt.sh",
      oldContent: "echo `date` # note\n",
      newContent: "echo `date`\n",
    });
    expect(btRes.ok).toBe(false);
    expect(btRes.issues[0]?.line).toBe(1);

    const extraRes = validateShellCommentCleanup({
      filePath: "tools/extra.sh",
      oldContent: "echo a\n",
      newContent: "echo a\necho b\n",
    });
    expect(extraRes.ok).toBe(false);
    expect(extraRes.issues[0]?.line).toBe(2);
  });

  it("支持带缩进 tab 的 <<-EOF here-doc 识别", () => {
    const result = validateShellCommentCleanup({
      filePath: "tools/hd.sh",
      oldContent: "cat <<-EOF\n\t# inside\n\tEOF\n# outside\n",
      newContent: "cat <<-EOF\n\tEOF\n",
    });
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.line).toBe(2);
  });
});

describe("verifyYamlCleanup", () => {
  it("工作流 run: | 删除合法行尾 # 注释通过并映射原始字节区间", async () => {
    const oldContent = [
      "name: wf",
      "jobs:",
      "  check:",
      "    steps:",
      "      - name: run",
      "        run: |",
      "          echo hello # note",
      "",
    ].join("\n");
    const newContent = [
      "name: wf",
      "jobs:",
      "  check:",
      "    steps:",
      "      - name: run",
      "        run: |",
      "          echo hello",
      "",
    ].join("\n");
    const verified = verifyYamlCleanup(".github/workflows/test.yml", oldContent, newContent);
    expect(verified.issues).toEqual([]);
    expect(verified.extraOldSpans).toHaveLength(1);

    const diffed = await diffFileCommentCleanup({
      filePath: ".github/workflows/test.yml",
      oldContent,
      newContent,
    });
    expect(diffed.ok).toBe(true);
    expect(diffed.issues).toEqual([]);
  });

  it("非工作流 YAML 改动普通 run 字段值仍被严格拦截", () => {
    const result = verifyYamlCleanup(
      "config/service.yml",
      'run: "echo hi # note"\n',
      'run: "echo hi"\n',
    );
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe("config/service.yml");
  });

  it("YAML 文档数量变化时报错", () => {
    const result = verifyYamlCleanup(
      "config/multi.yml",
      "a: 1\n---\nb: 2\n",
      "a: 1\n",
    );
    expect(result.issues.length).toBeGreaterThan(0);
  });
});

describe("diffFileCommentCleanup 细节边界", () => {
  it("TSX 中把 JSX 注释改成空花括号 {} 时报错", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "src/view.tsx",
      oldContent: "export const V = () => (\n  <div>\n    {/* old */}\n  </div>\n);\n",
      newContent: "export const V = () => (\n  <div>\n    {}\n  </div>\n);\n",
    });
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.line).toBe(3);
  });

  it("保留的注释顺序被调换时报错", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "src/order.ts",
      oldContent: "// first\n// second\nexport const a = 1;\n",
      newContent: "// second\n// first\nexport const a = 1;\n",
    });
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.line).toBe(2);
  });

  it("删除行内块注释时保留单个空格防粘连可通过", async () => {
    const tsRes = await diffFileCommentCleanup({
      filePath: "src/lex-space.ts",
      oldContent: "export function f(): number { return/* old */1; }\n",
      newContent: "export function f(): number { return 1; }\n",
    });
    expect(tsRes.ok).toBe(true);

    const cssRes = await diffFileCommentCleanup({
      filePath: "src/lex-space.css",
      oldContent: ".card { border: 1px/* old */solid red; }\n",
      newContent: ".card { border: 1px solid red; }\n",
    });
    expect(cssRes.ok).toBe(true);
  });

  it("Python 含 UTF-8 BOM 的文件仅删注释时通过", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "tools/bom.py",
      oldContent: "\uFEFFlabel = '中文'  # old header\n",
      newContent: "\uFEFFlabel = '中文'\n",
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("YAML !!set 集合仅删注释通过且不同集合报错", () => {
    const okRes = verifyYamlCleanup(
      "config/tags.yml",
      "# header\ntags: !!set\n  ? alpha\n  ? beta\n",
      "tags: !!set\n  ? alpha\n  ? beta\n",
    );
    expect(okRes.issues).toEqual([]);

    const badRes = verifyYamlCleanup(
      "config/tags.yml",
      "tags: !!set\n  ? alpha\n  ? beta\n",
      "tags: !!set\n  ? alpha\n  ? gamma\n",
    );
    expect(badRes.issues.length).toBeGreaterThan(0);
  });

  it("TSX 含兄弟文本节点删 JSX 注释时篡改真实文本仍必须报错", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "src/view-bad.tsx",
      oldContent: "export const View = () => <div>Hello {/* old */} world</div>;\n",
      newContent: "export const View = () => <div>Hell0  world</div>;\n",
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("TS 与 CSS 连续相邻块注释删除后未补空格必须报错", async () => {
    const tsRes = await diffFileCommentCleanup({
      filePath: "src/adj-bad.ts",
      oldContent: "export function f(): number { return/* c1 *//* c2 */1; }\n",
      newContent: "export function f(): number { return1; }\n",
    });
    expect(tsRes.ok).toBe(false);

    const cssRes = await diffFileCommentCleanup({
      filePath: "src/adj-bad.css",
      oldContent: ".card { border: 1px/*a*//*b*/solid red; }\n",
      newContent: ".card { border: 1pxsolid red; }\n",
    });
    expect(cssRes.ok).toBe(false);
  });

  it.each([
    {
      label: "$( ((true); cat <<'EOF'))",
      header: "out=$( ((true); cat <<'EOF'))",
    },
    {
      label: "$(((true); cat <<'EOF') )",
      header: "out=$(((true); cat <<'EOF') )",
    },
  ])("shell 中 $label 嵌套子 shell 不得放过删除 here-doc 正文 # 行", async ({ header }) => {
    const result = await diffFileCommentCleanup({
      filePath: "tools/dollar-subshell-hd.sh",
      oldContent: [
        "#!/usr/bin/env bash",
        header,
        "# heredoc payload",
        "body",
        "EOF",
        "",
      ].join("\n"),
      newContent: [
        "#!/usr/bin/env bash",
        header,
        "body",
        "EOF",
        "",
      ].join("\n"),
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });
});
