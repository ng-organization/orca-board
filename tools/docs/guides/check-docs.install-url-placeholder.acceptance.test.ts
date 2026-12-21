// #965 验收预写（第 2、3 条）：安装指南与 README 不再有占位下载地址，check:docs 加一道检查，文档里出现占位下载地址就失败。
// 第 3 条走 checkDocs 的内存文档源：README 两份与 docs/guide/ 下任一指南（含代码块里的安装命令和正文）出现
// <release-install.sh-url>、<...url...> 一类尖括号占位地址，或 https://example.com/.../install.sh 一类示例地址时，
// checkDocs 返回 ok: false，violations 点出对应文件与行号；全部用正式地址时通过。<64-char-sha256-hex>、<version> 这类
// 非地址的参数占位不算占位下载地址，不能误拦。
// 第 2 条只读仓库里的真实文档：四份文档都换成正式地址，各自不超过 150 行（install.docs.integration.test.ts 的既有约束照旧）。
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDocs, type DocsCheckSource } from "./check-docs.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const OFFICIAL_INSTALL_URL = "https://github.com/ng-organization/orca-board/releases/latest/download/install.sh";
const INSTALL_DOCS = ["README.md", "README.zh-CN.md", "docs/guide/en/index.md", "docs/guide/zh-CN/index.md"] as const;
const MAX_DOC_LINES = 150;

type FixtureFile =
  | "README.md"
  | "README.zh-CN.md"
  | "docs/guide/en/index.md"
  | "docs/guide/zh-CN/index.md"
  | "docs/guide/en/release.md"
  | "docs/guide/zh-CN/release.md";

const fence = (command: string): readonly string[] => ["```bash", command, "```", ""];

function readmeLines(lang: "en" | "zh-CN", url: string): readonly string[] {
  const en = lang === "en";
  const fingerprint = en ? "<64-char-sha256-hex>" : "<64位十六进制公钥指纹>";
  return [
    en ? "[简体中文](README.zh-CN.md)" : "[English](README.md)",
    "",
    "# orca-board",
    "",
    en ? "## Quick Install" : "## 快速安装",
    "",
    ...fence(`curl -fsSL ${url} | sh`),
    ...fence(`curl -fsSL ${url} | sh -s -- --expected-key-fingerprint ${fingerprint}`),
    ...fence("gh attestation verify orca-board-v<version>-<target>.tar.gz --repo ng-organization/orca-board"),
  ];
}

function guideIndexLines(lang: "en" | "zh-CN", url: string): readonly string[] {
  const en = lang === "en";
  const fingerprint = en ? "<64-char-sha256-hex>" : "<64位十六进制公钥指纹>";
  return [
    en ? "[简体中文](../zh-CN/index.md)" : "[English](../en/index.md)",
    "",
    en ? "# orca-board Guide" : "# orca-board 使用指南",
    "",
    en ? "## Install" : "## 安装",
    "",
    ...fence(`curl -fsSL ${url} | sh -s -- --expected-key-fingerprint ${fingerprint}`),
  ];
}

function releaseGuideLines(lang: "en" | "zh-CN", url: string): readonly string[] {
  return lang === "en"
    ? ["# Releasing", "", "## Verify install.sh", "", `Download install.sh from ${url} and verify it with the pinned public key.`, ""]
    : ["# 发版", "", "## 验签 install.sh", "", `从 ${url} 下载 install.sh，再用仓库里的固定公钥验签。`, ""];
}

function buildDocsFixture(urlFor: (file: FixtureFile) => string): Readonly<Record<string, string>> {
  return {
    "README.md": readmeLines("en", urlFor("README.md")).join("\n"),
    "README.zh-CN.md": readmeLines("zh-CN", urlFor("README.zh-CN.md")).join("\n"),
    "docs/guide/en/index.md": guideIndexLines("en", urlFor("docs/guide/en/index.md")).join("\n"),
    "docs/guide/zh-CN/index.md": guideIndexLines("zh-CN", urlFor("docs/guide/zh-CN/index.md")).join("\n"),
    "docs/guide/en/release.md": releaseGuideLines("en", urlFor("docs/guide/en/release.md")).join("\n"),
    "docs/guide/zh-CN/release.md": releaseGuideLines("zh-CN", urlFor("docs/guide/zh-CN/release.md")).join("\n"),
    "AGENTS.md": "# Rules\n\nKeep it concise.\n",
    "CLAUDE.md": "@AGENTS.md\n",
  };
}

function createMemoryDocsSource(files: Readonly<Record<string, string>>): DocsCheckSource {
  return {
    listFiles: () => Promise.resolve(Object.keys(files)),
    readFileText: (filePath) => Promise.resolve(files[filePath] ?? null),
  };
}

function linesContaining(content: string, needle: string): readonly number[] {
  return content
    .split("\n")
    .flatMap((line, index) => (line.includes(needle) ? [index + 1] : []));
}

interface PlaceholderCase {
  readonly file: FixtureFile;
  readonly placeholder: string;
  readonly where: string;
}

const PLACEHOLDER_CASES: readonly PlaceholderCase[] = [
  { file: "README.md", placeholder: "<release-install.sh-url>", where: "README.md 安装命令代码块" },
  { file: "README.zh-CN.md", placeholder: "<release-install.sh-url>", where: "README.zh-CN.md 安装命令代码块" },
  { file: "docs/guide/en/index.md", placeholder: "<release-install.sh-url>", where: "英文指南安装命令代码块" },
  { file: "docs/guide/zh-CN/index.md", placeholder: "<release-install.sh-url>", where: "中文指南安装命令代码块" },
  { file: "docs/guide/en/index.md", placeholder: "<install-url>", where: "英文指南里别的 <...url...> 尖括号占位" },
  { file: "README.md", placeholder: "<download-url>", where: "README.md 里别的 <...url...> 尖括号占位" },
  { file: "docs/guide/zh-CN/index.md", placeholder: "https://example.com/orca-board/install.sh", where: "中文指南里的 example.com 示例地址" },
  { file: "README.zh-CN.md", placeholder: "https://example.com/releases/latest/download/install.sh", where: "README.zh-CN.md 里的 example.com 示例地址" },
  { file: "docs/guide/en/release.md", placeholder: "https://example.com/downloads/install.sh", where: "英文发版指南正文里的 example.com 示例地址" },
  { file: "docs/guide/zh-CN/release.md", placeholder: "<release-install.sh-url>", where: "中文发版指南正文里的尖括号占位" },
];

describe("#965 第 3 条 / checkDocs 拦下占位下载地址", () => {
  it("全部文档用正式地址时通过，<64-char-sha256-hex>、<version>、<target> 这类参数占位不误拦", async () => {
    const result = await checkDocs(createMemoryDocsSource(buildDocsFixture(() => OFFICIAL_INSTALL_URL)));
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it.each(PLACEHOLDER_CASES)("$where（$placeholder）→ ok: false，violations 指到 $file 的对应行", async (item) => {
    const files = buildDocsFixture((file) => (file === item.file ? item.placeholder : OFFICIAL_INSTALL_URL));
    const content = files[item.file] ?? "";
    const expectedLines = linesContaining(content, item.placeholder);
    expect(expectedLines.length).toBeGreaterThan(0);

    const result = await checkDocs(createMemoryDocsSource(files));
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.file)).toEqual(result.violations.map(() => item.file));
    const reportedLines = result.violations.map((v) => v.line);
    expect(reportedLines).toEqual(expect.arrayContaining([...expectedLines]));
    expect(result.violations.every((v) => v.message.trim().length > 0)).toBe(true);
  });
});

const PLACEHOLDER_URL_PATTERNS: readonly RegExp[] = [
  /<release-install\.sh-url>/u,
  /<[^<>\s]*url[^<>\s]*>/iu,
  /https?:\/\/(?:[\w-]+\.)*example\.(?:com|org|net)\/\S*install\.sh/iu,
];

const readRepoText = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf8");

function listGuideMarkdown(): readonly string[] {
  return (["en", "zh-CN"] as const).flatMap((lang) =>
    readdirSync(join(REPO_ROOT, "docs", "guide", lang), { recursive: true, encoding: "utf8" })
      .filter((rel) => rel.endsWith(".md"))
      .map((rel) => `docs/guide/${lang}/${rel}`),
  );
}

describe("#965 第 2 条 / 仓库里的双语安装指南与 README 改用正式下载地址", () => {
  it("README 两份与 docs/guide/ 下全部指南都不再出现占位下载地址", () => {
    const docs = [...new Set([...INSTALL_DOCS, ...listGuideMarkdown()])];
    const hits = docs.flatMap((rel) =>
      readRepoText(rel)
        .split("\n")
        .flatMap((line, index) =>
          PLACEHOLDER_URL_PATTERNS.some((pattern) => pattern.test(line)) ? [`${rel}:${String(index + 1)}: ${line.trim()}`] : [],
        ),
    );
    expect(hits).toEqual([]);
  });

  it.each(INSTALL_DOCS)("%s 的一键安装命令改用正式地址 https://github.com/ng-organization/orca-board/releases/latest/download/install.sh", (rel) => {
    const text = readRepoText(rel);
    expect(text).toContain(OFFICIAL_INSTALL_URL);
    const curlLines = text.split("\n").filter((line) => /\bcurl\b[^\n]*\|\s*sh\b/u.test(line));
    expect(curlLines.length).toBeGreaterThan(0);
    expect(curlLines.filter((line) => !line.includes(OFFICIAL_INSTALL_URL))).toEqual([]);
  });

  it.each(INSTALL_DOCS)("%s 不超过 150 行", (rel) => {
    expect(readRepoText(rel).replace(/\n$/u, "").split("\n").length).toBeLessThanOrEqual(MAX_DOC_LINES);
  });
});
