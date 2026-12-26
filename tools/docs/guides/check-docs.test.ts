import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  checkDocs,
  createDefaultSource,
  type DocsCheckSource,
} from "./check-docs.ts";
import {
  maskInlineCodeSpans,
  splitMarkdownLines,
  stripAtxClosingHashes,
} from "./markdown-lines.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function createMemoryDocsSource(
  files: Readonly<Record<string, string>>,
): DocsCheckSource {
  return {
    listFiles: () => Promise.resolve(Object.keys(files)),
    readFileText: (filePath) => Promise.resolve(files[filePath] ?? null),
  };
}

const VALID_DOCS_FIXTURE: Readonly<Record<string, string>> = {
  "README.md": [
    "[简体中文](README.zh-CN.md)",
    "",
    "# orca-board",
    "",
    "## Install",
    "",
    "```bash",
    "# comment inside code fence is not a heading",
    "pnpm install",
    "```",
  ].join("\n"),
  "README.zh-CN.md": [
    "[English](README.md)",
    "",
    "# orca-board",
    "",
    "## 安装",
    "",
    "```bash",
    "# 代码块里的注释不算标题",
    "pnpm install",
    "```",
  ].join("\n"),
  "docs/guide/en/index.md": "# Guide\n\n## Quick Start\n\nRun it.\n",
  "docs/guide/zh-CN/index.md": "# 指南\n\n## 快速开始\n\n运行它。\n",
  "AGENTS.md": "# Rules\n\nKeep it concise.\n",
  "CLAUDE.md": "@AGENTS.md\n",
  "packages/charters/worker.md": "# Worker Charter\n\n@./shared-rules.md\n",
  "packages/charters/shared-rules.md": "Rule 1\nRule 2\n",
};

it("正常通过：README 第一行互链、guide 双语对齐、AGENTS 与章程展开 @ 导入后在 150 行内", async () => {
  const result = await checkDocs(createMemoryDocsSource(VALID_DOCS_FIXTURE));
  expect(result.ok).toBe(true);
  expect(result.pairedGuideCount).toBe(1);
  expect(result.violations).toEqual([]);
  const workerReport = result.instructionReports.find(
    (r) => r.file === "packages/charters/worker.md",
  );
  expect(workerReport?.ownLines).toBe(3);
  expect(workerReport?.expandedLines).toBe(4);
});

it("真实仓库文档通过 checkDocs", async () => {
  const result = await checkDocs(createDefaultSource(REPO_ROOT));
  expect(result.ok).toBe(true);
  expect(result.pairedGuideCount).toBeGreaterThanOrEqual(1);
  expect(result.violations).toEqual([]);
});

it("拦下 README 第一行缺互链、正文语言不符与标题不对齐", async () => {
  const bad = await checkDocs(
    createMemoryDocsSource({
      ...VALID_DOCS_FIXTURE,
      "README.md": "# orca-board\n\n[简体中文](README.zh-CN.md)\n\n这里漏了中文\n",
      "README.zh-CN.md": "No link on line one\n\n# orca-board\n\n## 第一节\n\n### 子节\n",
    }),
  );
  expect(bad.ok).toBe(false);
  const report = bad.violations.map((v) => v.message).join("\n");
  expect(report).toContain("README.md 第一行必须包含指向 README.zh-CN.md");
  expect(report).toContain("README.zh-CN.md 第一行必须包含指向 README.md");
  expect(report).toContain("不应包含中文字符");
  expect(report).toContain("中英文标题数量不一致");
});

it("拦下 docs/guide/ 缺配对文件、标题层级不对齐与放错子目录", async () => {
  const bad = await checkDocs(
    createMemoryDocsSource({
      ...VALID_DOCS_FIXTURE,
      "docs/guide/en/install.md": "# Install\n\n## Step 1\n",
      "docs/guide/zh-CN/install.md": "# 安装\n\n### 第一步\n",
      "docs/guide/en/only-en.md": "# Only English\n",
      "docs/guide/stray.md": "# Stray\n",
    }),
  );
  expect(bad.ok).toBe(false);
  const report = bad.violations.map((v) => v.message).join("\n");
  expect(report).toContain("标题层级不对齐");
  expect(report).toContain("缺少与 docs/guide/en/only-en.md 对应的中文指南");
  expect(report).toContain("docs/guide/ 下只允许放在 docs/guide/en/ 与 docs/guide/zh-CN/");
});

it("拦下 AGENTS.md 与章程展开 @ 导入后超 150 行、失效导入与循环导入，并忽略代码块内的 @ 示例", async () => {
  const longShared = Array.from({ length: 149 }, (...args) => `line ${String(args[1] + 1)}`).join(
    "\n",
  );
  const overLimit = await checkDocs(
    createMemoryDocsSource({
      ...VALID_DOCS_FIXTURE,
      "AGENTS.md": "# Agents\n@docs/extra.md\nline 3\n",
      "docs/extra.md": longShared,
      "packages/charters/worker.md": "# Worker\n@./missing.md\n@./loop-a.md\n",
      "packages/charters/loop-a.md": "@./loop-b.md\n",
      "packages/charters/loop-b.md": "@./loop-a.md\n",
    }),
  );
  expect(overLimit.ok).toBe(false);
  const report = overLimit.violations.map((v) => v.message).join("\n");
  expect(report).toContain("AGENTS.md 超过常读说明 150 行上限");
  expect(report).toContain("不存在或无法读取");
  expect(report).toContain("检测到循环 @ 导入");

  const codeExampleOk = await checkDocs(
    createMemoryDocsSource({
      ...VALID_DOCS_FIXTURE,
      "AGENTS.md": [
        "# Agents",
        "行内代码 `@docs/not-an-import.md` 和包名 @orca-board/i18n 与邮箱 user@example.com 不算导入。",
        "```md",
        "@docs/also-not-an-import.md",
        "```",
      ].join("\n"),
    }),
  );
  expect(codeExampleOk.ok).toBe(true);
});

it("拦下非 .md 章程超 150 行、packages/charters/ 下未登记后缀、*.spec.* 以及纯英文的中文指南", async () => {
  const over200 = Array.from({ length: 160 }, (...args) => `rule_${String(args[1])}: ok`).join(
    "\n",
  );
  const bad = await checkDocs(
    createMemoryDocsSource({
      ...VALID_DOCS_FIXTURE,
      "docs/guide/en/setup.md": "# Setup\n\nRun install.\n",
      "docs/guide/zh-CN/setup.md": "# Setup\n\nPure English pasted into zh-CN.\n",
      "packages/charters/planner.yml": over200,
      "packages/charters/run.sh": "#!/bin/sh\necho bad\n",
      "packages/charters/worker.spec.md": "# Spec\n",
    }),
  );
  expect(bad.ok).toBe(false);
  const report = bad.violations.map((v) => v.message).join("\n");
  expect(report).toContain("未包含中文正文");
  expect(report).toContain("packages/charters/planner.yml 超过常读说明 150 行上限");
  expect(report).toContain("未登记");
  expect(report).toContain("*.test.");
});

it("拦下 install.sh/install.sh.sig 非白名单地址及 URL 中的尖括号、OWNER/REPO 与 example.* 占位", async () => {
  const disallowedLines = [
    "curl -fsSL https://github.com/<org>/orca-board/releases/latest/download/install.sh | sh",
    "curl -fsSL https://<host>/install.sh | sh",
    "curl -fsSL https://github.com/OWNER/REPO/releases/latest/download/install.sh | sh",
    "curl -fsSL https://example.test/orca-board/install.sh | sh",
    "curl -fsSL https://example.com/install | sh",
    "curl -fsSLO https://mirror.invalid/orca-board/install.sh.sig",
    "See <https://other.invalid/install.sh> for download.",
    "Download **https://other.invalid/install.sh** now.",
    "curl -fsSL https://github.com/ng-organization/orca-board/releases/../../other/install.sh | sh",
  ];
  const bad = await checkDocs(
    createMemoryDocsSource({
      ...VALID_DOCS_FIXTURE,
      "docs/guide/en/index.md": [
        "# Guide",
        "",
        "## Quick Start",
        "",
        ...disallowedLines,
      ].join("\n"),
    }),
  );
  expect(bad.ok).toBe(false);
  expect(bad.violations.map((v) => ({ file: v.file, line: v.line }))).toEqual(
    disallowedLines.map((...args) => ({
      file: "docs/guide/en/index.md",
      line: 5 + args[1],
    })),
  );

  const allowed = await checkDocs(
    createMemoryDocsSource({
      ...VALID_DOCS_FIXTURE,
      "docs/guide/en/index.md": [
        "# Guide",
        "",
        "## Quick Start",
        "",
        "curl -fsSLO https://github.com/ng-organization/orca-board/releases/latest/download/install.sh",
        "curl -fsSLO https://github.com/ng-organization/orca-board/releases/latest/download/install.sh.sig",
      ].join("\n"),
    }),
  );
  expect(allowed.ok).toBe(true);
  expect(allowed.violations).toEqual([]);
});

it("markdown-lines：stripAtxClosingHashes 剥离尾随关闭井号，splitMarkdownLines 剥离 BOM 且忽略末尾单个换行", () => {
  expect(stripAtxClosingHashes("  Title ###  ")).toBe("Title");
  expect(stripAtxClosingHashes("###")).toBe("");
  expect(stripAtxClosingHashes("Title#")).toBe("Title#");
  expect(splitMarkdownLines("\uFEFF# Title\r\nBody\n")).toEqual(["# Title", "Body"]);
  expect(splitMarkdownLines("\uFEFF# Title\nBody\n\n")).toEqual(["# Title", "Body", ""]);
});

it("markdown-lines：maskInlineCodeSpans 用等长空格替换行内代码，checkDocs 放行英文文档行内代码中的中文", async () => {
  const line = "Run `中文示例` now";
  const masked = maskInlineCodeSpans(line);
  expect(masked).toBe("Run        now");
  expect(masked.length).toBe(line.length);

  const result = await checkDocs(
    createMemoryDocsSource({
      ...VALID_DOCS_FIXTURE,
      "docs/guide/en/index.md": "# Guide\n\nUse `中文示例` as sample text.\n",
      "docs/guide/zh-CN/index.md": "# 指南\n\n使用示例文本。\n",
    }),
  );
  expect(result.ok).toBe(true);
  expect(result.violations).toEqual([]);
});
