import { afterEach, describe, expect, it } from "vitest";
import { diffFileCommentCleanup } from "./comment-cleanup-diff.ts";
import {
  createPoisonedCommentExtractor,
  createTempDir,
  createTempGitRepo,
  runCommentCleanupCli,
  type TempDirHandle,
  type TempGitRepo,
} from "./comment-cleanup-diff-test-fixture.ts";

const tempDirs: TempDirHandle[] = [];
const tempRepos: TempGitRepo[] = [];

async function makeTempDir(): Promise<TempDirHandle> {
  const dir = await createTempDir();
  tempDirs.push(dir);
  return dir;
}

async function makeTempRepo(
  initialFiles: Readonly<Record<string, string>>,
): Promise<TempGitRepo> {
  const repo = await createTempGitRepo(initialFiles);
  tempRepos.push(repo);
  return repo;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await tempDirs.pop()?.cleanup();
  }
  while (tempRepos.length > 0) {
    await tempRepos.pop()?.cleanup();
  }
});

describe("通用注释清理比对", () => {
  it.each([
    {
      label: "TS 整行、块与行尾注释",
      filePath: "src/app.ts",
      oldContent: [
        "// old header",
        "export const value = 1; // old trailing",
        "",
        "/* old block */",
        "export const next = 2;",
        "",
      ].join("\n"),
      newContent: [
        "export const value = 1;",
        "",
        "export const next = 2;",
        "",
      ].join("\n"),
    },
    {
      label: "TSX 整行与 JSX 注释",
      filePath: "src/view.tsx",
      oldContent: [
        "// old component note",
        "export const View = () => (",
        "  <div>",
        "    {/* old jsx note */}",
        "    <span>ok</span>",
        "  </div>",
        ");",
        "",
      ].join("\n"),
      newContent: [
        "export const View = () => (",
        "  <div>",
        "    <span>ok</span>",
        "  </div>",
        ");",
        "",
      ].join("\n"),
    },
    {
      label: "JS 整行与行尾注释",
      filePath: "src/util.js",
      oldContent: "// old js\nexport const sum = (a, b) => a + b; // trailing\n",
      newContent: "export const sum = (a, b) => a + b;\n",
    },
    {
      label: "MJS 整行与行尾注释",
      filePath: "src/mod.mjs",
      oldContent: "// old mjs\nexport const id = 42; // trailing\n",
      newContent: "export const id = 42;\n",
    },
    {
      label: "CSS 整行与行尾块注释",
      filePath: "src/styles.css",
      oldContent: "/* old css */\n.box {\n  color: red; /* trailing */\n}\n",
      newContent: ".box {\n  color: red;\n}\n",
    },
    {
      label: "Python 整行与行尾注释",
      filePath: "tools/script.py",
      oldContent: "# old header\nvalue = 1  # trailing\n",
      newContent: "value = 1\n",
    },
    {
      label: "YAML 整行与行尾注释",
      filePath: "config/app.yml",
      oldContent: "# old header\nname: orca # trailing\nretries: 3\n",
      newContent: "name: orca\nretries: 3\n",
    },
  ])("删掉纯注释后通过：$label", async ({ filePath, oldContent, newContent }) => {
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(true);
    expect(result.checkedFiles).toBe(1);
    expect(result.issues).toEqual([]);
  });

  it.each([
    {
      label: "改动 TS 字面量",
      filePath: "src/app.ts",
      oldContent: "export const a = 1;\nexport const count = 1;\n",
      newContent: "export const a = 1;\nexport const count = 2;\n",
      expectedLine: 2,
    },
    {
      label: "删掉 JS 分号",
      filePath: "src/util.js",
      oldContent: "const a = 1;\nconst b = 2;\n",
      newContent: "const a = 1;\nconst b = 2\n",
      expectedLine: 2,
    },
    {
      label: "改动 CSS 属性值",
      filePath: "src/styles.css",
      oldContent: ".box {\n  color: red;\n}\n",
      newContent: ".box {\n  color: blue;\n}\n",
      expectedLine: 2,
    },
    {
      label: "改动 TSX 文本内容",
      filePath: "src/view.tsx",
      oldContent: "export const View = () => (\n  <div>ok</div>\n);\n",
      newContent: "export const View = () => (\n  <div>no</div>\n);\n",
      expectedLine: 2,
    },
  ])("改动非注释字符时报错：$label", async ({ filePath, oldContent, newContent, expectedLine }) => {
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBe(expectedLine);
  });

  it.each([
    {
      label: "删掉 TS 字符串内的网址 //",
      filePath: "src/url.ts",
      oldContent: 'export const url = "https://example.com/path";\n',
      newContent: 'export const url = "https:example.com/path";\n',
    },
    {
      label: "删掉 CSS url() 内的 //",
      filePath: "src/bg.css",
      oldContent: '.bg { background: url("https://example.com/a.png"); }\n',
      newContent: '.bg { background: url("https:example.com/a.png"); }\n',
    },
    {
      label: "删掉 Python 字符串内的 # 片段",
      filePath: "tools/color.py",
      oldContent: 'tag = "color #ff0000"\n',
      newContent: 'tag = "color "\n',
    },
    {
      label: "删掉 YAML 字符串内的 # 片段",
      filePath: "config/link.yml",
      oldContent: 'url: "https://example.com/#top"\n',
      newContent: 'url: "https://example.com/"\n',
    },
  ])("删掉字符串内的注释样字符时报错：$label", async ({ filePath, oldContent, newContent }) => {
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBe(1);
  });

  it.each([
    {
      label: "TS 新增注释",
      filePath: "src/add.ts",
      oldContent: "export const a = 1;\n",
      newContent: "// unexpected\nexport const a = 1;\n",
      expectedLine: 1,
    },
    {
      label: "TS 修改原有注释文字",
      filePath: "src/edit.ts",
      oldContent: "export const a = 1;\n// old\nexport const b = 2;\n",
      newContent: "export const a = 1;\n// new\nexport const b = 2;\n",
      expectedLine: 2,
    },
    {
      label: "Python 新增注释",
      filePath: "tools/add.py",
      oldContent: "x = 1\n",
      newContent: "# added\nx = 1\n",
      expectedLine: 1,
    },
    {
      label: "YAML 修改原有注释文字",
      filePath: "config/edit.yml",
      oldContent: "# old\nname: app\n",
      newContent: "# new\nname: app\n",
      expectedLine: 1,
    },
  ])("新增或改写注释时报错：$label", async ({ filePath, oldContent, newContent, expectedLine }) => {
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBe(expectedLine);
  });
});

describe("shell 文件严格核对", () => {
  it("删掉 [[ $line =~ ^([^ #]+) ]] 中 # 后面那截必须报错", async () => {
    const filePath = "tools/parse.sh";
    const oldContent = [
      "#!/usr/bin/env bash",
      "if [[ $line =~ ^([^ #]+) ]]; then echo hit; fi",
      "",
    ].join("\n");
    const newContent = [
      "#!/usr/bin/env bash",
      "if [[ $line =~ ^([^ ",
      "",
    ].join("\n");

    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBe(2);
  });

  it(".githooks/pre-commit 删掉普通整行注释通过，删掉正则中 # 后半截报错", async () => {
    const filePath = ".githooks/pre-commit";
    const okResult = await diffFileCommentCleanup({
      filePath,
      oldContent: "#!/usr/bin/env bash\n# hook comment\necho ok\n",
      newContent: "#!/usr/bin/env bash\necho ok\n",
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.checkedFiles).toBe(1);
    expect(okResult.issues).toEqual([]);

    const badResult = await diffFileCommentCleanup({
      filePath,
      oldContent: "#!/usr/bin/env bash\n[[ $line =~ ^([^ #]+) ]]\n",
      newContent: "#!/usr/bin/env bash\n[[ $line =~ ^([^ \n",
    });
    expect(badResult.ok).toBe(false);
    expect(badResult.issues.length).toBeGreaterThan(0);
    expect(badResult.issues[0]?.file).toBe(filePath);
    expect(badResult.issues[0]?.line).toBe(2);
  });

  it("删掉普通整行注释和安全的行尾注释通过", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "tools/ok.sh",
      oldContent: [
        "#!/usr/bin/env bash",
        "# whole line",
        "  # indented whole line",
        "echo ok # note",
        "",
      ].join("\n"),
      newContent: ["#!/usr/bin/env bash", "echo ok", ""].join("\n"),
    });
    expect(result.ok).toBe(true);
    expect(result.checkedFiles).toBe(1);
    expect(result.issues).toEqual([]);
  });

  it.each([
    {
      label: "here-doc 正文里的 # 整行",
      oldContent: [
        "#!/usr/bin/env bash",
        "cat <<'EOF'",
        "# inside heredoc",
        "body",
        "EOF",
        "",
      ].join("\n"),
      newContent: [
        "#!/usr/bin/env bash",
        "cat <<'EOF'",
        "body",
        "EOF",
        "",
      ].join("\n"),
      expectedLine: 3,
    },
    {
      label: "双引号跨行字符串里的 # 整行",
      oldContent: [
        "#!/usr/bin/env bash",
        'msg="line1',
        "# inside double quote",
        'line2"',
        "",
      ].join("\n"),
      newContent: [
        "#!/usr/bin/env bash",
        'msg="line1',
        'line2"',
        "",
      ].join("\n"),
      expectedLine: 3,
    },
    {
      label: "单引号跨行字符串里的 # 整行",
      oldContent: [
        "#!/usr/bin/env bash",
        "msg='line1",
        "# inside single quote",
        "line2'",
        "",
      ].join("\n"),
      newContent: [
        "#!/usr/bin/env bash",
        "msg='line1",
        "line2'",
        "",
      ].join("\n"),
      expectedLine: 3,
    },
  ])("删掉非注释上下文中的 # 整行时报错：$label", async ({ oldContent, newContent, expectedLine }) => {
    const filePath = "tools/quoted.sh";
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBe(expectedLine);
  });

  it.each([
    {
      label: "[[ ... == ... ]] 行尾 #",
      oldContent: "#!/usr/bin/env bash\n[[ $line == @(a| #b) ]]\n",
      newContent: "#!/usr/bin/env bash\n[[ $line == @(a|\n",
    },
    {
      label: "[[ ... != ... ]] 行尾 #",
      oldContent: "#!/usr/bin/env bash\n[[ $line != @(a| #b) ]]\n",
      newContent: "#!/usr/bin/env bash\n[[ $line != @(a|\n",
    },
    {
      label: "((...)) 行尾 #",
      oldContent: "#!/usr/bin/env bash\n((i++))# note\n",
      newContent: "#!/usr/bin/env bash\n((i++))\n",
    },
    {
      label: "$'\\'' 边界行尾 #",
      oldContent: "#!/usr/bin/env bash\necho \"${x//$'\\''/y}\" # note\n",
      newContent: "#!/usr/bin/env bash\necho \"${x//$'\\''/y}\"\n",
    },
  ])("删除有歧义边界内的行尾 # 时保守报错：$label", async ({ oldContent, newContent }) => {
    const filePath = "tools/ambiguous.sh";
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBe(2);
  });
});

describe("YAML 工作流 run: 脚本段严格核对", () => {
  it("run: | 里删掉 [[ $line =~ ^([^ #]+) ]] 中 # 后半截必须报错", async () => {
    const filePath = ".github/workflows/check.yml";
    const oldContent = [
      "name: check",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: parse",
      "        run: |",
      "          if [[ $line =~ ^([^ #]+) ]]; then echo hit; fi",
      "",
    ].join("\n");
    const newContent = [
      "name: check",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: parse",
      "        run: |",
      "          if [[ $line =~ ^([^ ",
      "",
    ].join("\n");

    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBe(8);
  });

  it("run: | 里删掉普通整行 # 注释通过", async () => {
    const filePath = ".github/workflows/ok.yml";
    const oldContent = [
      "name: ok",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: run",
      "        run: |",
      "          # shell comment in workflow",
      "          echo hello",
      "",
    ].join("\n");
    const newContent = [
      "name: ok",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: run",
      "        run: |",
      "          echo hello",
      "",
    ].join("\n");

    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(true);
    expect(result.checkedFiles).toBe(1);
    expect(result.issues).toEqual([]);
  });

  it("run: | 里删掉 here-doc 正文里的 # 整行必须报错", async () => {
    const filePath = ".github/workflows/heredoc.yml";
    const oldContent = [
      "name: heredoc",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: write",
      "        run: |",
      "          cat <<'EOF'",
      "          # inside heredoc",
      "          value",
      "          EOF",
      "",
    ].join("\n");
    const newContent = [
      "name: heredoc",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: write",
      "        run: |",
      "          cat <<'EOF'",
      "          value",
      "          EOF",
      "",
    ].join("\n");

    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBe(9);
  });
});

describe("Python ast 独立核对", () => {
  it("正常删掉 Python 纯 # 注释通过", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "tools/clean.py",
      oldContent: "# header\nx = 1\ny = 2  # trailing\n",
      newContent: "x = 1\ny = 2\n",
    });
    expect(result.ok).toBe(true);
    expect(result.checkedFiles).toBe(1);
    expect(result.issues).toEqual([]);
  });

  it.each([
    {
      label: "误将整行赋值 y = 2 认成注释并删掉",
      oldContent: "x = 1\ny = 2\n",
      newContent: "x = 1\n",
      falseCommentSnippet: "y = 2",
    },
    {
      label: "误将行内赋值 = 1 # keep 认成注释并删掉",
      oldContent: "x = 1 # keep\n",
      newContent: "x \n",
      falseCommentSnippet: "= 1 # keep",
    },
  ])("即使注入坏 extractor，$label 仍会被 python3 ast 拦住", async ({
    oldContent,
    newContent,
    falseCommentSnippet,
  }) => {
    const filePath = "tools/sample.py";
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
      extractor: createPoisonedCommentExtractor(oldContent, falseCommentSnippet),
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBeGreaterThanOrEqual(1);
  });

  it("改动导致 Python 语法错误时报错", async () => {
    const filePath = "tools/broken.py";
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent: "def run():\n    return 1\n",
      newContent: "def run(:\n    return 1\n",
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
  });
});

describe("YAML 解析值独立核对", () => {
  it("正常删掉 YAML 纯 # 注释通过", async () => {
    const result = await diffFileCommentCleanup({
      filePath: "config/clean.yml",
      oldContent: "# header\nname: orca\nretries: 3 # note\n",
      newContent: "name: orca\nretries: 3\n",
    });
    expect(result.ok).toBe(true);
    expect(result.checkedFiles).toBe(1);
    expect(result.issues).toEqual([]);
  });

  it.each([
    {
      label: "误将 YAML 键值 retries: 3 认成注释并删掉",
      oldContent: "name: orca\nretries: 3\n",
      newContent: "name: orca\n",
      falseCommentSnippet: "retries: 3",
    },
    {
      label: "误将 YAML 字符串值里的 #frag 认成注释并删掉",
      oldContent: "url: https://example.com/a#frag\n",
      newContent: "url: https://example.com/a\n",
      falseCommentSnippet: "#frag",
    },
  ])("即使注入坏 extractor，$label 仍会被 yaml 解析值核对拦住", async ({
    oldContent,
    newContent,
    falseCommentSnippet,
  }) => {
    const filePath = "config/app.yml";
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent,
      newContent,
      extractor: createPoisonedCommentExtractor(oldContent, falseCommentSnippet),
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
    expect(result.issues[0]?.line).toBeGreaterThanOrEqual(1);
  });

  it("改动导致 YAML 语法错误时报错", async () => {
    const filePath = "config/broken.yml";
    const result = await diffFileCommentCleanup({
      filePath,
      oldContent: "name: orca\n",
      newContent: "name: [unclosed\n",
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe(filePath);
  });
});

describe("CLI 模式", () => {
  it("--help 退出码为 0 且输出单文件与 git 范围模式参数", async () => {
    const res = await runCommentCleanupCli(["--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("--old");
    expect(res.stdout).toContain("--new");
    expect(res.stdout).toContain("--path");
    expect(res.stdout).toContain("--base");
  });

  it("单文件模式：删纯注释退出码 0，非注释改动与 shell 必红退出码非 0 且含文件名和行号", async () => {
    const dir = await makeTempDir();
    const oldTs = await dir.write("old.ts", "// old\nexport const value = 1;\n");
    const newTsOk = await dir.write("new-ok.ts", "export const value = 1;\n");
    const oldTsBad = await dir.write("old-bad.ts", "export const keep = 0;\nexport const value = 1;\n");
    const newTsBad = await dir.write("new-bad.ts", "export const keep = 0;\nexport const value = 2;\n");

    const okRes = await runCommentCleanupCli([
      "--old",
      oldTs,
      "--new",
      newTsOk,
      "--path",
      "src/sample.ts",
    ]);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdout).toContain("1");

    const badRes = await runCommentCleanupCli([
      "--old",
      oldTsBad,
      "--new",
      newTsBad,
      "--path",
      "src/sample.ts",
    ]);
    expect(badRes.exitCode).not.toBe(0);
    expect(badRes.stderr).toContain("src/sample.ts");
    expect(badRes.stderr).toMatch(/\b2\b/);

    const oldSh = await dir.write("old.sh", "#!/usr/bin/env bash\n[[ $line =~ ^([^ #]+) ]]\n");
    const newShBad = await dir.write("new-bad.sh", "#!/usr/bin/env bash\n[[ $line =~ ^([^ \n");
    const badShRes = await runCommentCleanupCli([
      "--old",
      oldSh,
      "--new",
      newShBad,
      "--path",
      "tools/check.sh",
    ]);
    expect(badShRes.exitCode).not.toBe(0);
    expect(badShRes.stderr).toContain("tools/check.sh");
    expect(badShRes.stderr).toMatch(/\b2\b/);
  });

  it("git 范围模式：仅删注释提交通过，工作区改动非注释代码失败", async () => {
    const repo = await makeTempRepo({
      "src/a.ts": "export const a = 1;\n// old a\n",
      "tools/b.py": "value = 1\n# old b\n",
    });
    const baseSha = await repo.git("rev-parse", "HEAD");

    await repo.git("checkout", "-b", "feat/cleanup");
    await repo.write("src/a.ts", "export const a = 1;\n");
    await repo.write("tools/b.py", "value = 1\n");
    await repo.commitAll("chore: remove comments");

    const okRes = await runCommentCleanupCli([
      "--base",
      baseSha,
      "--repo-root",
      repo.root,
    ]);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdout).toContain("2");

    await repo.write("src/a.ts", "export const a = 99;\n");
    const badRes = await runCommentCleanupCli([
      "--base",
      baseSha,
      "--repo-root",
      repo.root,
    ]);
    expect(badRes.exitCode).not.toBe(0);
    expect(badRes.stderr).toContain("src/a.ts");
    expect(badRes.stderr).toMatch(/\b1\b/);
  });
});
