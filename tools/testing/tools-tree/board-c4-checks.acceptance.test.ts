// #657 验收预写（纯单元测试，不起子进程、不加载 ESLint）：
// 标准 1：apps/board/tailwind-checked-dirs.json 与读它的 tools/eslint-rules/tailwind/tailwind-checked-dirs.ts 已删除；
//         eslint.config.ts、根目录配置以及 apps/、packages/、tools/ 下的代码不再引用 tailwind-checked-dirs
//         （注释行不算；本文件自身除外）。
// 标准 2：check-style-tokens.ts 导出的 checkStyleTokens（#635 起已是对外检查入口）对硬编码字号、间距、
//         自定义属性定义与内联数值样式报错时，文案里不再出现已废弃的 --font-size-*、--space-*；
//         字号提示新名 --text-*，间距提示 --spacing 或 --space-safe-*。
// 标准 3：当前 apps/board/src/ 下只有白名单里的 5 份 .css（新加 .css 必须报的行为见同名 e2e 测试）。
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareCodeUnitOrder, isEnoentError } from "../../quality/check-shared.ts";
import { checkStyleTokens, type StyleTokenViolation } from "../../quality/check-style-tokens.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOARD_SRC_REL = "apps/board/src";
const STALE_MANIFEST_REL = "apps/board/tailwind-checked-dirs.json";
const STALE_READER_REL = "tools/eslint-rules/tailwind/tailwind-checked-dirs.ts";
const STALE_REF_RE = /tailwind-checked-dirs/u;
const OWN_ACCEPTANCE_FILE = "tools/testing/tools-tree/board-c4-checks.acceptance.test.ts";
const SCANNED_TOP_DIRS = ["apps", "packages", "tools"] as const;
const SKIPPED_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", "dist", "coverage", ".git"]);
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|json)$/u;
const ALLOWED_BOARD_CSS = [
  "apps/board/src/agents/shell/shell-drawer.css",
  "apps/board/src/shared/markdown/safe-markdown.css",
  "apps/board/src/shared/tokens.css",
  "apps/board/src/styles.css",
  "apps/board/src/terminals/screen/terminal-screen.css",
] as const;

const DEPRECATED_FONT_RE = /--font-size-/u;
const DEPRECATED_SPACE_RE = /--space-(?!safe-)/u;
const NEW_FONT_RE = /--text-/u;
const NEW_SPACING_RE = /--spacing|--space-safe-/u;

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await stat(absPath);
    return true;
  } catch (err: unknown) {
    if (isEnoentError(err)) return false;
    throw err;
  }
}

async function walkFiles(absDir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(absDir, { withFileTypes: true });
  } catch (err: unknown) {
    if (isEnoentError(err)) return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const absPath = join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIR_NAMES.has(entry.name)) await walkFiles(absPath, out);
    } else if (entry.isFile()) {
      out.push(relative(REPO_ROOT, absPath).split("\\").join("/"));
    }
  }
}

async function listRootCodeFiles(): Promise<string[]> {
  const entries = await readdir(REPO_ROOT, { withFileTypes: true });
  return entries.filter((e) => e.isFile() && CODE_FILE_RE.test(e.name)).map((e) => e.name);
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

async function findStaleManifestReferences(): Promise<string[]> {
  const files = await listRootCodeFiles();
  for (const top of SCANNED_TOP_DIRS) await walkFiles(join(REPO_ROOT, top), files);
  const hits: string[] = [];
  for (const relPath of files) {
    if (!CODE_FILE_RE.test(relPath) || relPath === OWN_ACCEPTANCE_FILE) continue;
    const lines = (await readFile(join(REPO_ROOT, relPath), "utf8")).split("\n");
    lines.forEach((line, idx) => {
      if (STALE_REF_RE.test(line) && !isCommentLine(line)) hits.push(`${relPath}:${String(idx + 1)}`);
    });
  }
  return hits.sort(compareCodeUnitOrder);
}

describe("#657 标准 1：删掉 tailwind-checked-dirs.json 和读它的代码", () => {
  it("#657 标准 1：apps/board/tailwind-checked-dirs.json 已不存在", async () => {
    expect(await pathExists(join(REPO_ROOT, STALE_MANIFEST_REL))).toBe(false);
  });

  it("#657 标准 1：tools/eslint-rules/tailwind/tailwind-checked-dirs.ts 已不存在", async () => {
    expect(await pathExists(join(REPO_ROOT, STALE_READER_REL))).toBe(false);
  });

  it("#657 标准 1：eslint.config.ts 不再引用 tailwind-checked-dirs", async () => {
    const config = await readFile(join(REPO_ROOT, "eslint.config.ts"), "utf8");
    expect(config).not.toMatch(STALE_REF_RE);
  });

  it("#657 标准 1：根目录配置与 apps/、packages/、tools/ 下的代码不再读 tailwind-checked-dirs", async () => {
    expect(await findStaleManifestReferences()).toEqual([]);
  });
});

type HintKind = "font" | "spacing" | "custom-property";

interface ExpectedHint {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly kind: HintKind;
}

const LEGACY_CSS_REL = "apps/board/src/agents/tree/legacy-sizes.css";
const LEGACY_TSX_REL = "apps/board/src/agents/tree/LegacyInline.tsx";
const FIXTURE_FILES: Readonly<Record<string, readonly string[]>> = {
  "apps/board/src/shared/tokens.css": ["@theme static {", "  --spacing: 4px;", "  --text-caption: 13px;", "}"],
  [LEGACY_CSS_REL]: [
    ".legacy-sizes {",
    "  font-size: 14px;",
    "  font: bold 14px sans-serif;",
    "  padding: 12px;",
    "  margin-bottom: calc(var(--spacing) + env(safe-area-inset-bottom));",
    "  --legacy-gap: 4px;",
    "}",
  ],
  [LEGACY_TSX_REL]: [
    "export function LegacyFont(): unknown {",
    "  return <div style={{ fontSize: 14 }} />;",
    "}",
    "export function LegacyPadding(): unknown {",
    "  return <div style={{ padding: 12 }} />;",
    "}",
    "export function LegacyMargin(props: { readonly gap: number }): unknown {",
    "  return <div style={{ margin: `${String(props.gap)}px` }} />;",
    "}",
  ],
};

const EXPECTED_HINTS: readonly ExpectedHint[] = [
  { name: ".css font-size: 14px", file: LEGACY_CSS_REL, line: 2, kind: "font" },
  { name: ".css font 简写里的 14px", file: LEGACY_CSS_REL, line: 3, kind: "font" },
  { name: ".css padding: 12px", file: LEGACY_CSS_REL, line: 4, kind: "spacing" },
  { name: ".css 间距里的 env()", file: LEGACY_CSS_REL, line: 5, kind: "spacing" },
  { name: ".css 自定义属性定义 --legacy-gap", file: LEGACY_CSS_REL, line: 6, kind: "custom-property" },
  { name: ".tsx 内联 fontSize: 14", file: LEGACY_TSX_REL, line: 2, kind: "font" },
  { name: ".tsx 内联 padding: 12", file: LEGACY_TSX_REL, line: 5, kind: "spacing" },
  { name: ".tsx 内联拼接 px 的 margin", file: LEGACY_TSX_REL, line: 8, kind: "spacing" },
];

function assertNewTokenHint(kind: HintKind, message: string): void {
  expect(message).not.toMatch(DEPRECATED_FONT_RE);
  expect(message).not.toMatch(DEPRECATED_SPACE_RE);
  if (kind !== "spacing") expect(message).toMatch(NEW_FONT_RE);
  if (kind !== "font") expect(message).toMatch(NEW_SPACING_RE);
}

describe("#657 标准 2：check:style-tokens 报错文案改用新记号名", () => {
  let fixtureRoot: string | undefined;
  let violations: readonly StyleTokenViolation[] = [];

  beforeAll(async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), "orca-acceptance-657-unit-"));
    for (const [relPath, lines] of Object.entries(FIXTURE_FILES)) {
      const absPath = join(fixtureRoot, ...relPath.split("/"));
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, `${lines.join("\n")}\n`, "utf8");
    }
    violations = await checkStyleTokens(fixtureRoot);
  });

  afterAll(async () => {
    if (fixtureRoot !== undefined) await rm(fixtureRoot, { recursive: true, force: true });
  });

  it.each(EXPECTED_HINTS)("#657 标准 2：$name 仍报错，且提示新记号名", (hint) => {
    const messages = violations
      .filter((v) => v.file === hint.file && v.line === hint.line)
      .map((v) => v.message);
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) assertNewTokenHint(hint.kind, message);
  });

  it("#657 标准 2：所有报错文案都不再出现 --font-size-* 或 --space-*", () => {
    expect(violations.length).toBeGreaterThan(0);
    const stale = violations
      .filter((v) => DEPRECATED_FONT_RE.test(v.message) || DEPRECATED_SPACE_RE.test(v.message))
      .map((v) => `${v.file}:${String(v.line)}: ${v.message}`);
    expect(stale).toEqual([]);
  });
});

describe("#657 标准 3：apps/board/src/ 下的 .css 只有白名单 5 份", () => {
  it("#657 标准 3：当前 apps/board/src/ 下的 .css 恰好是白名单里的 5 份", async () => {
    const files: string[] = [];
    await walkFiles(join(REPO_ROOT, ...BOARD_SRC_REL.split("/")), files);
    const cssFiles = files.filter((f) => f.toLowerCase().endsWith(".css")).sort(compareCodeUnitOrder);
    expect(cssFiles).toEqual([...ALLOWED_BOARD_CSS].sort(compareCodeUnitOrder));
  });
});
