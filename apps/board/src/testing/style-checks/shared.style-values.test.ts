/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import {
  findColorLiterals,
  isAllowedFontShorthand,
  isAllowedFontSize,
  isAllowedSpacing,
  parseCss,
  SPACING_PROPERTY_RE,
} from "./css-declarations-test-fixture.ts";
import { readTextFile } from "./board-files-test-fixture.ts";
import { scanHtml, scanScript, type SourceChunk } from "./source-scan-test-fixture.ts";

// #323 1：apps/board/ 下的 .css、.ts、.tsx、.html（测试文件、src/testing/、构建产物和依赖除外），
// 取值表 shared/tokens.css 以外，颜色、字号、间距只引用取值表，且不定义自定义属性。
const BOARD_FILE_KEYS = Object.keys(
  import.meta.glob([
    "../../../**/*.{css,ts,tsx,html}",
    "!../../../dist/**",
    "!../../../node_modules/**",
    "!../../../**/*.test.{ts,tsx}",
    "!../../../**/*-test-fixture.{ts,tsx}",
    "!../../../src/testing/**",
  ]),
);
const GLOB_BASE = "file:///apps/board/src/testing/style-checks/";
const TOKENS_PATH = "apps/board/src/shared/tokens.css";

interface ScannedDeclaration {
  readonly where: string;
  readonly property: string;
  readonly value: string;
}

interface BoardScan {
  readonly cssFiles: readonly string[];
  readonly declarations: readonly ScannedDeclaration[];
  readonly rawColorChunks: readonly { readonly where: string; readonly text: string }[];
  readonly customPropertyDefinitions: readonly string[];
}

function scanCss(path: string, css: string, lineOffset: number, into: MutableScan): void {
  const parsed = parseCss(css);
  for (const d of parsed.declarations) {
    into.declarations.push({ where: `${path}:${String(d.line + lineOffset)}`, property: d.property, value: d.value });
  }
  for (const atRule of parsed.atRules) {
    if (/^@property\b/iu.test(atRule.prelude)) {
      into.customPropertyDefinitions.push(`${path}:${String(atRule.line + lineOffset)} ${atRule.prelude}`);
    }
  }
}

function scanHtmlFile(path: string, text: string, into: MutableScan): void {
  const html = scanHtml(text);
  for (const sheet of html.styleSheets) scanCss(path, sheet.text, sheet.line - 1, into);
  for (const attr of html.styleAttributes) scanCss(path, `x{${attr.text}}`, attr.line - 1, into);
  into.rawColorChunks.push(...html.attributeValues.map((chunk: SourceChunk) => ({ where: `${path}:${String(chunk.line)}`, text: chunk.text })));
}

function scanScriptFile(path: string, text: string, into: MutableScan): void {
  const script = scanScript(text);
  into.rawColorChunks.push(...script.strings.map((chunk) => ({ where: `${path}:${String(chunk.line)}`, text: chunk.text })));
  into.declarations.push(...script.styleEntries.map((e) => ({ where: `${path}:${String(e.line)}`, property: e.property, value: e.value })));
  into.customPropertyDefinitions.push(...script.customPropertyLines.map((line) => `${path}:${String(line)}`));
}

interface MutableScan {
  cssFiles: string[];
  declarations: ScannedDeclaration[];
  rawColorChunks: { where: string; text: string }[];
  customPropertyDefinitions: string[];
}

function scanBoard(): BoardScan {
  const scan: MutableScan = { cssFiles: [], declarations: [], rawColorChunks: [], customPropertyDefinitions: [] };
  const files = BOARD_FILE_KEYS.map((key) => ({ key, path: new URL(key, GLOB_BASE).pathname.slice(1) }))
    .filter((file) => file.path !== TOKENS_PATH)
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((file) => ({ path: file.path, text: readTextFile(new URL(file.key, import.meta.url)) }));
  for (const file of files) {
    if (file.path.endsWith(".css")) {
      scan.cssFiles.push(file.path);
      scanCss(file.path, file.text, 0, scan);
    } else if (file.path.endsWith(".html")) scanHtmlFile(file.path, file.text, scan);
    else scanScriptFile(file.path, file.text, scan);
  }
  return scan;
}

const SCAN = scanBoard();

function describeDeclaration(d: ScannedDeclaration): string {
  return `${d.where} ${d.property}: ${d.value}`;
}

describe("#323 1 取值只在取值表里（apps/board/ 下 shared/tokens.css 以外）", () => {
  it("#323 1 扫到了 tokens.css 以外的样式文件（防止空扫）", () => {
    expect(SCAN.cssFiles.length).toBeGreaterThan(0);
  });

  it("#323 1 没有颜色字面值（十六进制、rgb()/hsl()/… 颜色函数、CSS 颜色名）", () => {
    const inDeclarations = SCAN.declarations.flatMap((d) =>
      findColorLiterals(d.value, { namedColors: true }).map((hit) => `${describeDeclaration(d)}  ← ${hit}`),
    );
    const inOtherText = SCAN.rawColorChunks.flatMap((chunk) =>
      findColorLiterals(chunk.text, { namedColors: false }).map((hit) => `${chunk.where} "${chunk.text}"  ← ${hit}`),
    );
    const found = [...inDeclarations, ...inOtherText];
    expect(found, `共 ${String(found.length)} 处颜色字面值`).toEqual([]);
  });

  it("#323 1 font-size 和 font 简写里的字号只用 var(--text-…) 或全局关键字", () => {
    const found = SCAN.declarations
      .filter(
        (d) =>
          (d.property === "font-size" && !isAllowedFontSize(d.value)) ||
          (d.property === "font" && !isAllowedFontShorthand(d.value)),
      )
      .map(describeDeclaration);
    expect(found, `共 ${String(found.length)} 处字号没用 var(--text-…)`).toEqual([]);
  });

  it("#323 1 padding*、margin*、gap、row-gap、column-gap 只用 var(--spacing)/var(--space-safe-…)、0、auto、全局关键字或只含这些的 calc()", () => {
    const found = SCAN.declarations
      .filter((d) => SPACING_PROPERTY_RE.test(d.property) && !isAllowedSpacing(d.value))
      .map(describeDeclaration);
    expect(found, `共 ${String(found.length)} 处间距没用 var(--spacing)/var(--space-safe-…)`).toEqual([]);
  });

  it("#323 1 tokens.css 以外不定义自定义属性（--xxx:）", () => {
    const found = [
      ...SCAN.declarations.filter((d) => d.property.startsWith("--")).map(describeDeclaration),
      ...SCAN.customPropertyDefinitions,
    ];
    expect(found, `共 ${String(found.length)} 处在取值表以外定义了自定义属性`).toEqual([]);
  });

  it("removes legacy .sidebar-issues-page and .sidebar-ci-page rules after U13/U14 Tailwind migrations", () => {
    const filesDefiningLegacyGhPages = SCAN.cssFiles.filter((cssPath) => {
      const key = `../../../${cssPath.slice("apps/board/".length)}`;
      const parsed = parseCss(readTextFile(new URL(key, import.meta.url)));
      return parsed.declarations.some(
        (decl) => decl.selector === ".sidebar-issues-page" || decl.selector === ".sidebar-ci-page",
      );
    });
    expect(filesDefiningLegacyGhPages).toEqual([]);
  });
});
