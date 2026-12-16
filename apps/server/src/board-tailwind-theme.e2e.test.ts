import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { build as viteBuild } from "vite";
import { expect, it } from "vitest";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const STYLES_CSS_PATH = join(BOARD_DIR, "src/styles.css");
const TOKENS_CSS_PATH = join(BOARD_DIR, "src/shared/tokens.css");

const PROBE_CLASSES = [
  "bg-bg-page", "text-body", "rounded-lg", "p-2", "gap-1.5",
  "md:flex", "font-semibold", "ease-out", "pt-(--space-safe-top)", "max-w-md",
  "bg-red-500", "text-2xl", "rounded-2xl", "shadow-2xl",
] as const;

const FORBIDDEN_SELECTORS = [".bg-red-500", ".text-2xl", ".rounded-2xl", ".shadow-2xl"] as const;

// 与 apps/board/src/shared/shared.token-values-kept.test.ts 的 ORIGINAL_VALUES 同一批 95 个旧记号。
const ORIGINAL_95_ROWS = [
  "--color-bg-page=#101114|--color-bg-surface=#17191d|--color-bg-subtle=#1d2026|--color-bg-raised=#232730|--color-bg-raised-hover=#323846|--color-bg-hover=#232730|--color-bg-selected=#1a3868|--color-border-subtle=#2a2e37",
  "--color-border-strong=#3a404d|--color-border-waiting=#d99b38|--color-text-primary=#eeeeef|--color-text-secondary=#bcc0ca|--color-text-muted=#9da3b0|--color-text-on-accent=#0e1014|--color-accent=#76a8ff|--color-accent-strong=#5b93f7",
  "--color-accent-bg=#16253d|--color-accent-bg-hover=#1d3150|--color-accent-border=#2d4a7a|--color-accent-ring=rgba(118, 168, 255, 0.24)|--color-danger-fg=#f6897e|--color-danger-bg=#331919|--color-danger-border=#6b2b2b|--color-danger-solid=#f0705f",
  "--color-warning-border=#6e4f1d|--color-warning-ring=rgba(217, 155, 56, 0.28)|--color-warning-badge-bg=rgba(243, 189, 99, 0.16)|--color-status-waiting-fg=#f3bd63|--color-status-waiting-bg=#2f2310|--color-status-working-fg=#82b4ff|--color-status-working-bg=#15253d",
  "--color-status-reply-fg=#7cdbc5|--color-status-reply-bg=#122a26|--color-status-error-fg=#f6897e|--color-status-error-bg=#331919|--color-status-idle-fg=#bcc0ca|--color-status-idle-bg=#22252d|--color-status-unreported-fg=#9da3b0|--color-status-unreported-bg=#1d2026",
  "--color-diff-added-fg=#8be0a4|--color-diff-added-bg=#12291c|--color-diff-removed-fg=#f6897e|--color-diff-removed-bg=#311819|--color-terminal-bg=#0d0f12|--color-terminal-fg=#d2d4d9|--color-terminal-selection-bg=#264f78|--color-terminal-ansi-0=#1e222a",
  "--color-terminal-ansi-1=#e06c75|--color-terminal-ansi-2=#73c991|--color-terminal-ansi-3=#e5c07b|--color-terminal-ansi-4=#61afef|--color-terminal-ansi-5=#c678dd|--color-terminal-ansi-6=#56b6c2|--color-terminal-ansi-7=#d2d4d9|--color-terminal-ansi-8=#5c6370",
  "--color-terminal-ansi-9=#f4878f|--color-terminal-ansi-10=#8fe0aa|--color-terminal-ansi-11=#f2d394|--color-terminal-ansi-12=#85c7ff|--color-terminal-ansi-13=#da99ed|--color-terminal-ansi-14=#7ad3de|--color-terminal-ansi-15=#f4f5f7|--color-shadow=rgba(0, 0, 0, 0.45)",
  '--font-sans=-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif|--font-mono=ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  "--font-size-xs=11px|--font-size-sm=12px|--font-size-body=13px|--font-size-md=14px|--font-size-lg=15px|--font-size-xl=16px|--line-height-tight=1.2|--line-height-body=1.4|--space-px=1px|--space-2xs=2px|--space-xs=4px|--space-sm=6px|--space-md=8px",
  "--space-lg=12px|--space-xl=16px|--space-2xl=24px|--space-3xl=32px|--space-safe-bottom=env(safe-area-inset-bottom, 0px)|--radius-none=0px|--radius-sm=3px|--radius-md=6px|--radius-lg=8px|--radius-full=9999px",
  "--size-border-width=1px|--size-tree-guide-width=12px|--size-tree-guide-stroke=1px|--size-label-tag-min-width=18px|--size-label-tag-max-width=84px|--size-status-dot-slot=16px|--size-status-dot=12px",
] as const;

interface CssDecl {
  readonly property: string;
  readonly value: string;
  readonly selectors: readonly string[];
  readonly atRules: readonly string[];
}

function parseTokenTable(): readonly (readonly [string, string])[] {
  return ORIGINAL_95_ROWS.flatMap((row) => row.split("|")).map((entry) => {
    const eq = entry.indexOf("=");
    return [entry.slice(0, eq), entry.slice(eq + 1)] as const;
  });
}

function skipQuoted(text: string, start: number): number {
  const quote = text.charAt(start);
  let i = start + 1;
  while (i < text.length && text.charAt(i) !== quote) {
    i += text.charAt(i) === "\\" ? 2 : 1;
  }
  return Math.min(i + 1, text.length);
}

function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch === '"' || ch === "'") {
      const end = skipQuoted(source, i);
      out += source.slice(i, end);
      i = end;
    } else if (ch === "/" && source.charAt(i + 1) === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close === -1 ? source.length : close + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function splitSelectors(selector: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector.charAt(i);
    if (ch === "\\") {
      i += 1;
    } else if (ch === "(" || ch === "[") {
      depth += 1;
    } else if (ch === ")" || ch === "]") {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      parts.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = selector.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function recordStatement(segment: string, stack: readonly string[], decls: CssDecl[]): void {
  if (segment.startsWith("@")) return;
  const colon = segment.indexOf(":");
  if (colon <= 0 || stack.length === 0) return;
  const rawProp = segment.slice(0, colon).trim();
  const selector = stack.findLast((item) => !item.startsWith("@")) ?? "";
  decls.push({
    property: rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase(),
    value: segment.slice(colon + 1).replace(/!\s*important\s*$/iu, "").trim(),
    selectors: splitSelectors(selector),
    atRules: stack.filter((item) => item.startsWith("@")),
  });
}

function applyBoundary(ch: string, seg: string, stack: string[], decls: CssDecl[]): void {
  if (ch === "{") {
    stack.push(seg);
    return;
  }
  if (seg.length > 0) recordStatement(seg, stack, decls);
  if (ch === "}") stack.pop();
}

function parseBuiltCss(source: string): readonly CssDecl[] {
  const text = stripComments(source);
  const decls: CssDecl[] = [];
  const stack: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipQuoted(text, i) - 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (depth === 0 && (ch === "{" || ch === ";" || ch === "}")) {
      applyBoundary(ch, text.slice(start, i).trim(), stack, decls);
      start = i + 1;
    }
  }
  return decls;
}

function toHexByte(num: number): string {
  return Math.max(0, Math.min(255, Math.round(num))).toString(16).padStart(2, "0");
}

function normalizeColor(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/u.exec(s);
  if (hexMatch !== null) {
    const h = hexMatch[1] ?? "";
    const full = h.length <= 4 ? h.replace(/./gu, (c) => c + c) : h;
    return full.length === 8 && full.endsWith("ff") ? `#${full.slice(0, 6)}` : `#${full}`;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)\s*(?:[,/]\s*([0-9.]+%?)\s*)?\)$/u.exec(s);
  if (rgbMatch === null) return null;
  const r = toHexByte(Number(rgbMatch[1]));
  const g = toHexByte(Number(rgbMatch[2]));
  const b = toHexByte(Number(rgbMatch[3]));
  const rawAlpha = rgbMatch[4];
  if (rawAlpha === undefined) return `#${r}${g}${b}`;
  const alpha = rawAlpha.endsWith("%") ? Number(rawAlpha.slice(0, -1)) / 100 : Number(rawAlpha);
  const aHex = toHexByte(alpha * 255);
  return aHex === "ff" ? `#${r}${g}${b}` : `#${r}${g}${b}${aHex}`;
}

function normalizeCssValue(raw: string): string {
  const color = normalizeColor(raw);
  if (color !== null) return color;
  return raw.trim().replace(/'/gu, '"').replace(/\s*,\s*/gu, ",").replace(/\(\s+/gu, "(").replace(/\s+\)/gu, ")").replace(/\s+/gu, " ").replace(/(?<![\d.])0px\b/giu, "0").toLowerCase();
}

function findVarCall(value: string): { readonly start: number; readonly end: number; readonly inner: string } | null {
  const start = value.indexOf("var(");
  if (start === -1) return null;
  let depth = 0;
  for (let i = start + 3; i < value.length; i += 1) {
    if (value.charAt(i) === "(") depth += 1;
    if (value.charAt(i) === ")") depth -= 1;
    if (depth === 0) return { start, end: i + 1, inner: value.slice(start + 4, i) };
  }
  return null;
}

function evalSimpleCalc(value: string): string {
  const trimmed = value.trim();
  const lenTimesNum = /^calc\(\s*(\d+\.?\d*|\.\d+)(px|rem|em)\s*\*\s*(\d+\.?\d*|\.\d+)\s*\)$/iu.exec(trimmed);
  if (lenTimesNum !== null) return `${String(Number(lenTimesNum[1]) * Number(lenTimesNum[3]))}${lenTimesNum[2] ?? ""}`;
  const numTimesLen = /^calc\(\s*(\d+\.?\d*|\.\d+)\s*\*\s*(\d+\.?\d*|\.\d+)(px|rem|em)\s*\)$/iu.exec(trimmed);
  if (numTimesLen !== null) return `${String(Number(numTimesLen[1]) * Number(numTimesLen[2]))}${numTimesLen[3] ?? ""}`;
  const numDivNum = /^calc\(\s*(\d+\.?\d*|\.\d+)\s*\/\s*(\d+\.?\d*|\.\d+)\s*\)$/iu.exec(trimmed);
  if (numDivNum !== null && Number(numDivNum[2]) !== 0) return String(Number(numDivNum[1]) / Number(numDivNum[2]));
  return trimmed;
}

function resolveCssValue(raw: string, rootMap: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 16) return raw.trim();
  const call = findVarCall(raw);
  if (call === null) return evalSimpleCalc(raw);
  const comma = call.inner.indexOf(",");
  const name = (comma === -1 ? call.inner : call.inner.slice(0, comma)).trim();
  const fallback = comma === -1 ? undefined : call.inner.slice(comma + 1).trim();
  const found = rootMap.get(name);
  const replacement = found !== undefined && found !== "initial" ? found : fallback;
  if (replacement === undefined) return evalSimpleCalc(raw);
  const resolved = resolveCssValue(replacement, rootMap, depth + 1);
  return resolveCssValue(raw.slice(0, call.start) + resolved + raw.slice(call.end), rootMap, depth + 1);
}

function collectUnconditionalRootDecls(decls: readonly CssDecl[]): ReadonlyMap<string, readonly string[]> {
  const byProp = new Map<string, string[]>();
  for (const d of decls) {
    if (!d.property.startsWith("--") || !d.selectors.includes(":root")) continue;
    if (!d.atRules.every((rule) => /^@layer\b/iu.test(rule))) continue;
    const list = byProp.get(d.property) ?? [];
    list.push(d.value);
    byProp.set(d.property, list);
  }
  return byProp;
}

function readEmittedCss(outDir: string): string {
  const assetsDir = join(outDir, "assets");
  const cssFiles = readdirSync(assetsDir).filter((name) => name.endsWith(".css")).sort();
  return cssFiles.map((name) => readFileSync(join(assetsDir, name), "utf8")).join("\n");
}

async function buildBoardProductionCss(): Promise<string> {
  const outDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-board-prod-css-")));
  try {
    await viteBuild({ root: BOARD_DIR, mode: "production", logLevel: "silent", build: { outDir, emptyOutDir: true } });
    return readEmittedCss(outDir);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

async function buildThemeProbeCss(): Promise<string> {
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-board-tw-probe-")));
  const outDir = join(workDir, "dist");
  const stylesRel = relative(workDir, STYLES_CSS_PATH).split("\\").join("/");
  writeFileSync(join(workDir, "probe.html"), `<div class="${PROBE_CLASSES.join(" ")}"></div>\n`);
  writeFileSync(join(workDir, "probe.css"), `@import "${stylesRel}";\n@source "./probe.html";\n`);
  try {
    await viteBuild({
      root: BOARD_DIR,
      mode: "production",
      logLevel: "silent",
      build: { outDir, emptyOutDir: true, rolldownOptions: { input: { probe: join(workDir, "probe.css") } } },
    });
    return readEmittedCss(outDir);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function findDecl(decls: readonly CssDecl[], selector: string, property: string): CssDecl | undefined {
  return decls.findLast((d) => d.selectors.includes(selector) && d.property === property);
}

it("#634 验收 1（主题测试）：经唯一配置编出看板 CSS，生成看板记号与保留类、清掉自带命名空间且 max-w-md 取容器宽", async () => {
  const tokensSource = stripComments(readFileSync(TOKENS_CSS_PATH, "utf8"));
  expect.soft(tokensSource, "tokens.css 不得使用 --*: initial 全清主题").not.toMatch(/--\*\s*:\s*initial\b/iu);

  const decls = parseBuiltCss(await buildThemeProbeCss());
  const rootMap = new Map([...collectUnconditionalRootDecls(decls)].map(([k, vals]) => [k, vals.at(-1) ?? ""]));
  const allSelectors = new Set(decls.flatMap((d) => d.selectors));

  const bgPage = findDecl(decls, ".bg-bg-page", "background-color");
  const textBodySize = findDecl(decls, ".text-body", "font-size");
  const textBodyLeading = findDecl(decls, ".text-body", "line-height");
  const roundedLg = findDecl(decls, ".rounded-lg", "border-radius");
  const pad2 = findDecl(decls, ".p-2", "padding");
  const gap15 = findDecl(decls, ".gap-1\\.5", "gap");
  const mdFlex = findDecl(decls, ".md\\:flex", "display");
  const fontSemibold = findDecl(decls, ".font-semibold", "font-weight");
  const easeOut = findDecl(decls, ".ease-out", "transition-timing-function");
  const ptSafeTop = findDecl(decls, ".pt-\\(--space-safe-top\\)", "padding-top");
  const maxWMd = findDecl(decls, ".max-w-md", "max-width");

  expect.soft(normalizeCssValue(resolveCssValue(bgPage?.value ?? "", rootMap)), ".bg-bg-page 取看板 --color-bg-page").toBe("#101114");
  expect.soft(normalizeCssValue(resolveCssValue(textBodySize?.value ?? "", rootMap)), ".text-body 字号为 16px").toBe("16px");
  expect.soft(normalizeCssValue(resolveCssValue(textBodyLeading?.value ?? "", rootMap)), ".text-body 行距为 1.6").toBe("1.6");
  expect.soft(normalizeCssValue(resolveCssValue(roundedLg?.value ?? "", rootMap)), ".rounded-lg 取看板 --radius-lg (8px)").toBe("8px");
  expect.soft(normalizeCssValue(resolveCssValue(pad2?.value ?? "", rootMap)), ".p-2 基于 --spacing: 4px 为 8px").toBe("8px");
  expect.soft(normalizeCssValue(resolveCssValue(gap15?.value ?? "", rootMap)), ".gap-1.5 基于 --spacing: 4px 为 6px").toBe("6px");
  expect.soft(mdFlex?.value, "md:flex 生成 display: flex").toBe("flex");
  expect.soft(mdFlex?.atRules.some((r) => /^@media\b/iu.test(r)), "md:flex 位于 @media 断点内").toBe(true);
  expect.soft(normalizeCssValue(resolveCssValue(fontSemibold?.value ?? "", rootMap)), ".font-semibold 保留字重 600").toBe("600");
  expect.soft(resolveCssValue(easeOut?.value ?? "", rootMap), ".ease-out 保留缓动曲线").toMatch(/cubic-bezier|ease-out/iu);
  expect.soft(normalizeCssValue(ptSafeTop?.value ?? ""), "pt-(--space-safe-top) 引用根变量").toBe("var(--space-safe-top)");
  expect.soft(maxWMd?.value ?? "", ".max-w-md 不应被 --spacing-md / --space-md 顶掉").not.toMatch(/--spac(?:ing|e)-md\b/iu);
  expect.soft(normalizeCssValue(resolveCssValue(maxWMd?.value ?? "", rootMap)), ".max-w-md 取容器宽 28rem").toBe("28rem");

  for (const forbidden of FORBIDDEN_SELECTORS) {
    expect.soft(allSelectors.has(forbidden), `已清掉默认命名空间，不应生成 ${forbidden}`).toBe(false);
  }
  expect(allSelectors.has(".bg-bg-page"), "主题编译应生成 .bg-bg-page").toBe(true);
});

it("#634 验收 2（产物守护）：生产构建 CSS 保留 95 个旧记号名，各恰好一份且值不变", async () => {
  const expected = parseTokenTable();
  expect(expected.length, "旧记号清单应恰好 95 个").toBe(95);

  const rootDecls = collectUnconditionalRootDecls(parseBuiltCss(await buildBoardProductionCss()));
  const actual = Object.fromEntries(
    expected.map(([name]) => {
      const values = rootDecls.get(name) ?? [];
      return [name, { count: values.length, value: values.length === 1 ? normalizeCssValue(values[0] ?? "") : values }];
    }),
  );
  const want = Object.fromEntries(
    expected.map(([name, rawVal]) => [name, { count: 1, value: normalizeCssValue(rawVal) }]),
  );
  expect(actual).toEqual(want);
});
