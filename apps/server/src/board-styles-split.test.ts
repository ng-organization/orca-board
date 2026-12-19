// #322 验收：看板样式按功能区拆进各功能文件夹以后一直成立的几条——
// 第 1 条（#656 U17 删旧 CSS 后，入口 styles.css 必须引入 tailwindcss 和 shared/tokens.css、不引已删旧 CSS，允许包含迁留的基线与 @utility 规则；shared/tokens.css 在；别的 .css 都在已有的功能文件夹
// 或 shared/ 里；index.html 只引 styles.css）、第 2 条（每份 .css 不超过 600 行）、第 4 条里「tokens.css 只有一块 :root」。
// 第 3 条（接起来跟原文件逐条一样）、第 4 条「一字不差」、第 5 条（构建结果跟主干一样）判单时比，不留在仓库里。
// 放在后台这边：要读文件，看板目录不许引 Node 内置模块（vitest 下 .css 用 ?raw 也读成空串）；tools/ 是受保护路径。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const SRC_DIR = join(BOARD_DIR, "src");
const ENTRY = "styles.css";
const TOKENS = "shared/tokens.css";
const MAX_CSS_LINES = 600;

interface CssBlock {
  readonly prelude: string;
  readonly body: string;
}

interface CssScan {
  readonly blocks: readonly CssBlock[];
  // 最后一块 } 之后剩下的文字（去掉空白）；块前面多出来的语句会落在下一块的 prelude 里。
  readonly trailing: string;
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//gu, "");
}

function squash(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

// 字符串里的括号不算：先把引号里的内容换成等长空格，再在原文上按位置切。
function maskStrings(css: string): string {
  return css.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/gu, (match) => " ".repeat(match.length));
}

function scanTopLevelBlocks(css: string): CssScan {
  const masked = maskStrings(css);
  const blocks: CssBlock[] = [];
  let depth = 0;
  let segmentStart = 0;
  let bodyStart = 0;
  for (let index = 0; index < masked.length; index += 1) {
    const ch = masked.charAt(index);
    if (ch === "{") {
      if (depth === 0) bodyStart = index + 1;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth !== 0) continue;
      blocks.push({ prelude: squash(css.slice(segmentStart, bodyStart - 1)), body: css.slice(bodyStart, index) });
      segmentStart = index + 1;
    }
  }
  return { blocks, trailing: squash(css.slice(segmentStart)) };
}

// 相对 dir 的 .css 路径（用 / 分隔），按名字排。
function listCssFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((rel) => rel.split("\\").join("/"))
    .filter((rel) => rel.endsWith(".css"))
    .sort();
}

// rel 相对 apps/board/src。
function readStyle(rel: string): string {
  const path = join(SRC_DIR, rel);
  expect(existsSync(path), `apps/board/src/${rel} 不存在`).toBe(true);
  return stripComments(readFileSync(path, "utf8"));
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const breaks = text.split("\n").length - 1;
  return text.endsWith("\n") ? breaks : breaks + 1;
}

// 已有的功能文件夹：里面除了 .css 还有别的（代码或子文件夹）；只放样式的新文件夹不算。src 根和 testing/ 不算。
function isFeatureFolder(relDir: string): boolean {
  if (relDir === "" || /^testing(?:\/|$)/u.test(relDir)) return false;
  return readdirSync(join(SRC_DIR, relDir), { withFileTypes: true }).some(
    (entry) => entry.isDirectory() || !entry.name.endsWith(".css"),
  );
}

it("#322 1 / #656 U17：apps/board/src/styles.css 引入 tailwindcss 和 shared/tokens.css，且不引已删旧 CSS", () => {
  const css = readStyle(ENTRY);
  const importRe = /@import\s+(?:url\(\s*([^)]*?)\s*\)|("[^"]*"|'[^']*'))\s*;/gu;
  const targets = [...css.matchAll(importRe)].map((match) =>
    (match[1] ?? match[2] ?? "").trim().replace(/^["']|["']$/gu, ""),
  );
  expect(targets, 'styles.css 必须包含 @import "tailwindcss";').toContain("tailwindcss");
  expect(targets, 'styles.css 必须包含 @import "./shared/tokens.css";').toContain("./shared/tokens.css");
  const missing = targets
    .filter((target) => target.startsWith("."))
    .filter((target) => !existsSync(resolve(SRC_DIR, target)));
  expect(missing, "styles.css 仍 @import 了不存在的旧 CSS 文件").toEqual([]);
});

it("#322 1：apps/board/src/shared/tokens.css 在", () => {
  expect(listCssFiles(SRC_DIR)).toEqual(expect.arrayContaining([TOKENS]));
});

it("#322 1：别的样式文件都在 apps/board/src/ 下已有的功能文件夹或 shared/ 里", () => {
  const misplaced = listCssFiles(SRC_DIR).filter((rel) => {
    if (rel === ENTRY) return false;
    const slash = rel.lastIndexOf("/");
    return !isFeatureFolder(slash < 0 ? "" : rel.slice(0, slash));
  });
  expect(misplaced, "这些样式文件在 src 根上、testing/ 里或只放样式的新文件夹里").toEqual([]);
});

it("#322 1：apps/board/index.html 只引用 src/styles.css 一份样式", () => {
  const html = readFileSync(join(BOARD_DIR, "index.html"), "utf8");
  const cssRefs = [...html.matchAll(/[^\s"'()=<>]+\.css(?![\w-])/gu)].map((match) =>
    match[0].replace(/[?#].*$/u, "").replace(/^(?:\.?\/)+/u, ""),
  );
  expect(cssRefs).toEqual(["src/styles.css"]);
});

it("#322 2：apps/board/src/ 下每份 .css 不超过 600 行", () => {
  const files = listCssFiles(SRC_DIR);
  expect(files.length, "apps/board/src/ 下一份 .css 都没有").toBeGreaterThan(0);
  const tooLong = files
    .map((rel) => ({ file: rel, lines: countLines(readFileSync(join(SRC_DIR, rel), "utf8")) }))
    .filter((entry) => entry.lines > MAX_CSS_LINES);
  expect(tooLong).toEqual([]);
});

it("#322 4：shared/tokens.css 顶层只有 :root 与可选 @theme（或 @theme static）块，无嵌套与杂项", () => {
  const scan = scanTopLevelBlocks(readStyle(TOKENS));
  const preludes = scan.blocks.map((block) => block.prelude);
  const allowed = new Set([":root", "@theme", "@theme static"]);
  expect(preludes.filter((p) => !allowed.has(p)), "tokens.css 顶层存在不允许的块或杂项语句").toEqual([]);
  expect(preludes.filter((p) => p === ":root"), "tokens.css 应恰好有一块 :root").toHaveLength(1);
  expect(preludes.filter((p) => p.startsWith("@theme")).length, "tokens.css 至多一块 @theme").toBeLessThanOrEqual(1);
  expect(scan.trailing, "顶层块后面还有别的").toBe("");
  expect(scan.blocks.filter((block) => block.body.includes("{")), "顶层块里不该再套规则").toEqual([]);
});
