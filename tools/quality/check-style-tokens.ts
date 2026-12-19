import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import {
  compareCodeUnitOrder,
  countNewlines,
  isEnoentError,
  runCliIfMain,
} from "./check-shared.ts";
import {
  TOKENS_FILE_REL,
  checkCssText,
  checkTailwindClassList,
  type StyleTokenViolation,
} from "./style-tokens/style-tokens-css.ts";
import { checkTsText } from "./style-tokens/style-tokens-ts.ts";

export type { StyleTokenViolation };

const BOARD_DIR_REL = "apps/board";
const BOARD_SRC_PREFIX = "apps/board/src/";
const TESTING_DIR_PREFIX = "apps/board/src/testing/";
const CHECKED_EXTENSIONS: ReadonlySet<string> = new Set([".css", ".ts", ".tsx", ".html"]);

export const ALLOWED_BOARD_SRC_CSS_FILES: ReadonlySet<string> = new Set([
  "apps/board/src/agents/shell/shell-drawer.css",
  "apps/board/src/shared/markdown/safe-markdown.css",
  TOKENS_FILE_REL,
  "apps/board/src/styles.css",
  "apps/board/src/terminals/screen/terminal-screen.css",
]);
const SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", "dist", "coverage", ".git"]);
const HTML_TAG_OPEN_RE = /^<([A-Za-z][A-Za-z0-9:-]*)/u;
const HTML_STYLE_ATTR_RE = /(?:^|[\s/])style\s*=\s*(?:"([^"]*)"|'([^']*)')/giu;
const HTML_CLASS_ATTR_RE = /(?:^|[\s/])class\s*=\s*(?:"([^"]*)"|'([^']*)')/giu;

function isExcludedBoardFile(relPath: string): boolean {
  if (relPath === TOKENS_FILE_REL || relPath.startsWith(TESTING_DIR_PREFIX)) return true;
  const fileName = relPath.slice(relPath.lastIndexOf("/") + 1);
  return fileName.includes(".test.") || fileName.includes("-test-fixture.");
}

async function assertBoardDirExists(boardAbs: string): Promise<void> {
  let stats;
  try {
    stats = await stat(boardAbs);
  } catch (err: unknown) {
    if (isEnoentError(err)) {
      throw new Error(`找不到看板目录：${boardAbs}（请检查 --root 参数或仓库根目录）`, {
        cause: err,
      });
    }
    throw err;
  }
  if (!stats.isDirectory()) {
    throw new Error(`看板路径不是目录：${boardAbs}`);
  }
}

interface BoardFileCollection {
  readonly checkedFiles: string[];
  readonly disallowedSrcCssFiles: string[];
}

function recordBoardFileEntry(
  relPath: string,
  ext: string,
  collection: BoardFileCollection,
): void {
  if (ext === ".css" && relPath.startsWith(BOARD_SRC_PREFIX) && !ALLOWED_BOARD_SRC_CSS_FILES.has(relPath)) {
    collection.disallowedSrcCssFiles.push(relPath);
  }
  if (CHECKED_EXTENSIONS.has(ext) && !isExcludedBoardFile(relPath)) {
    collection.checkedFiles.push(relPath);
  }
}

async function collectBoardFiles(
  absDir: string,
  relPrefix: string,
  collection: BoardFileCollection,
): Promise<void> {
  const entries = await readdir(absDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const relPath = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) {
        await collectBoardFiles(join(absDir, entry.name), relPath, collection);
      }
      continue;
    }
    if (entry.isFile()) {
      recordBoardFileEntry(relPath, extname(entry.name).toLowerCase(), collection);
    }
  }
}

function compareViolations(a: StyleTokenViolation, b: StyleTokenViolation): number {
  if (a.file !== b.file) return compareCodeUnitOrder(a.file, b.file);
  if (a.line !== b.line) return a.line - b.line;
  return compareCodeUnitOrder(a.value, b.value);
}

function findHtmlTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  return -1;
}

function scanHtmlAttrMatches(
  html: string,
  tagStart: number,
  tagEnd: number,
  pattern: RegExp,
  onAttrValue: (value: string, lineOffset: number) => void,
): void {
  const tagSlice = html.slice(tagStart, tagEnd + 1);
  for (const match of tagSlice.matchAll(pattern)) {
    const value = match[1] ?? match[2];
    if (value === undefined || value.trim().length === 0) continue;
    const valueOffsetInTag = match[0].indexOf(value);
    const absPos = tagStart + match.index + Math.max(0, valueOffsetInTag);
    onAttrValue(value, countNewlines(html, absPos));
  }
}

function scanHtmlTagAttributes(
  file: string,
  html: string,
  tagStart: number,
  tagEnd: number,
  out: StyleTokenViolation[],
): void {
  scanHtmlAttrMatches(html, tagStart, tagEnd, HTML_STYLE_ATTR_RE, (val, offset) => {
    out.push(...checkCssText(file, val, offset));
  });
  scanHtmlAttrMatches(html, tagStart, tagEnd, HTML_CLASS_ATTR_RE, (val, offset) => {
    out.push(...checkTailwindClassList(file, val, offset + 1));
  });
}

function findCloseTag(html: string, tagName: string, from: number): {
  readonly contentEnd: number;
  readonly nextPos: number;
} {
  const closeRe = new RegExp(`</${tagName}\\s*>`, "giu");
  closeRe.lastIndex = from;
  const match = closeRe.exec(html);
  return match === null
    ? { contentEnd: html.length, nextPos: html.length }
    : { contentEnd: match.index, nextPos: match.index + match[0].length };
}

function scanHtmlEmbeddedBlock(
  file: string,
  html: string,
  tagName: "style" | "script",
  innerStart: number,
  out: StyleTokenViolation[],
): number {
  const { contentEnd, nextPos } = findCloseTag(html, tagName, innerStart);
  const inner = html.slice(innerStart, contentEnd);
  if (inner.trim().length > 0) {
    const lineOffset = countNewlines(html, innerStart);
    out.push(
      ...(tagName === "style"
        ? checkCssText(file, inner, lineOffset)
        : checkTsText(file, inner, lineOffset)),
    );
  }
  return nextPos;
}

function scanHtmlTagAt(
  file: string,
  html: string,
  lt: number,
  out: StyleTokenViolation[],
): number {
  if (html.startsWith("<!--", lt)) {
    const endComment = html.indexOf("-->", lt + 4);
    return endComment === -1 ? html.length : endComment + 3;
  }
  const tagMatch = HTML_TAG_OPEN_RE.exec(html.slice(lt));
  if (tagMatch === null) return lt + 1;
  const tagEnd = findHtmlTagEnd(html, lt + tagMatch[0].length);
  if (tagEnd === -1) return html.length;
  scanHtmlTagAttributes(file, html, lt, tagEnd, out);
  const tagName = (tagMatch[1] ?? "").toLowerCase();
  if (tagName === "style" || tagName === "script") {
    return scanHtmlEmbeddedBlock(file, html, tagName, tagEnd + 1, out);
  }
  return tagEnd + 1;
}

export function checkHtmlText(
  file: string,
  html: string,
): readonly StyleTokenViolation[] {
  const violations: StyleTokenViolation[] = [];
  let pos = 0;
  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) break;
    pos = scanHtmlTagAt(file, html, lt, violations);
  }
  return violations;
}

function checkFileByExtension(
  relPath: string,
  content: string,
): readonly StyleTokenViolation[] {
  const ext = extname(relPath).toLowerCase();
  if (ext === ".css") return checkCssText(relPath, content);
  if (ext === ".html") return checkHtmlText(relPath, content);
  return checkTsText(relPath, content);
}

function createDisallowedCssFileViolation(relPath: string): StyleTokenViolation {
  return {
    file: relPath,
    line: 1,
    value: relPath,
    message: `禁止在 ${BOARD_SRC_PREFIX} 下新增白名单以外的样式文件 "${relPath}"；请改用 Tailwind 工具类与 ${TOKENS_FILE_REL} 中的主题记号（仅允许保留白名单内的 ${String(ALLOWED_BOARD_SRC_CSS_FILES.size)} 份 .css）。`,
  };
}

export async function checkStyleTokens(
  root: string,
): Promise<readonly StyleTokenViolation[]> {
  const boardAbs = join(root, "apps", "board");
  await assertBoardDirExists(boardAbs);
  const collection: BoardFileCollection = { checkedFiles: [], disallowedSrcCssFiles: [] };
  await collectBoardFiles(boardAbs, BOARD_DIR_REL, collection);
  collection.checkedFiles.sort(compareCodeUnitOrder);
  collection.disallowedSrcCssFiles.sort(compareCodeUnitOrder);

  const violations: StyleTokenViolation[] = collection.disallowedSrcCssFiles.map(
    createDisallowedCssFileViolation,
  );
  for (const relPath of collection.checkedFiles) {
    const content = await readFile(join(root, ...relPath.split("/")), "utf8");
    violations.push(...checkFileByExtension(relPath, content));
  }
  violations.sort(compareViolations);
  return violations;
}

export function formatStyleTokenViolations(
  violations: readonly StyleTokenViolation[],
): string {
  return violations
    .map((v) => `${v.file}:${String(v.line)}: ${v.message}`)
    .join("\n");
}

function parseRootArg(argv: readonly string[]): string {
  if (argv.length === 0) return process.cwd();
  if (argv.length === 2 && argv[0] === "--root" && argv[1] !== undefined && argv[1].length > 0) {
    return resolve(argv[1]);
  }
  throw new Error(
    `参数错误：${argv.join(" ")}；用法：node tools/quality/check-style-tokens.ts [--root <目录>]`,
  );
}

async function runCli(): Promise<void> {
  const root = parseRootArg(process.argv.slice(2));
  const violations = await checkStyleTokens(root);
  if (violations.length > 0) {
    process.stderr.write(
      `看板样式取值表检查未通过，共 ${String(violations.length)} 处问题：\n${formatStyleTokenViolations(violations)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `看板样式取值表检查通过：${BOARD_DIR_REL}/ 下取值表以外未发现硬编码颜色、字号、间距或自定义属性定义。\n`,
  );
}

runCliIfMain(import.meta.url, "看板样式取值表检查", runCli);
