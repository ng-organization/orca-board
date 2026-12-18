import { describe, expect, it } from "vitest";
import { readTextFile, readTextFileIfExists } from "./board-files-test-fixture.ts";
import {
  composite,
  contrastRatio,
  parseCssColor,
  relativeLuminance,
  type Rgba,
} from "./color-contrast-test-fixture.ts";
import { parseCss, resolveVars } from "./css-declarations-test-fixture.ts";

// #323 2、3：按小单里固定的名字读取值表 apps/board/src/shared/tokens.css；取值里引用别的变量的先解开再算。
// 只认不在 @media/@supports 等条件块里的声明，同名后写的为准。
// 半透明的颜色按浏览器的叠法算：页面底色叠在白底上，面板底色叠在页面底色上，
// 状态底色叠在面板底色上，文字颜色叠在它所在的底色上。
const TOKENS_SOURCE = readTextFileIfExists(new URL("../../shared/tokens.css", import.meta.url));

const WHITE: Rgba = { r: 1, g: 1, b: 1, a: 1 };
const MIN_CONTRAST = 4.5;
const MAX_BG_LUMINANCE = 0.05;
const EXPECTED_BODY_FONT_PX = 16;
const ROOT_FONT_PX = 16;
const STATUSES = ["waiting", "working", "reply", "error", "done", "idle", "unreported"] as const;
const TEXT_TOKENS = [
  "--color-text-primary",
  "--color-text-secondary",
  "--color-text-muted",
  "--color-prose-body",
  "--color-prose-strong",
] as const;
const BG_TOKENS = ["--color-bg-page", "--color-bg-surface"] as const;

interface TokenTable {
  readonly custom: ReadonlyMap<string, string>;
  readonly colorScheme: readonly string[];
}

function isTopLevelTokenBlock(selector: string, atRules: readonly string[]): boolean {
  if (atRules.length === 0) return selector === ":root";
  return selector === "" && atRules.length === 1 && /^@theme(?:\s+static)?$/u.test(atRules[0] ?? "");
}

function readTokens(): TokenTable {
  if (TOKENS_SOURCE === undefined) throw new Error("apps/board/src/shared/tokens.css 不在");
  const unconditional = parseCss(TOKENS_SOURCE).declarations.filter((d) =>
    isTopLevelTokenBlock(d.selector, d.atRules),
  );
  return {
    custom: new Map(
      unconditional
        .filter((d) => d.property.startsWith("--") && !d.property.includes("*"))
        .map((d) => [d.property, d.value]),
    ),
    colorScheme: unconditional.filter((d) => d.property === "color-scheme").map((d) => d.value),
  };
}

function tokenValue(tokens: TokenTable, name: string): string {
  const raw = tokens.custom.get(name);
  if (raw === undefined) throw new Error(`tokens.css 没定义 ${name}`);
  return resolveVars(raw, tokens.custom);
}

function tokenColor(tokens: TokenTable, name: string): Rgba {
  return parseCssColor(tokenValue(tokens, name));
}

function backgroundColor(tokens: TokenTable, name: (typeof BG_TOKENS)[number]): Rgba {
  const page = composite(tokenColor(tokens, "--color-bg-page"), WHITE);
  return name === "--color-bg-page" ? page : composite(tokenColor(tokens, "--color-bg-surface"), page);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function toPx(value: string): number {
  const match = /^(-?[\d.]+)(px|rem|pt)$/u.exec(value.trim());
  if (match === null) throw new Error(`长度值 "${value}" 换算不了（请用 px、rem 或 pt）`);
  const factor = new Map([["px", 1], ["rem", ROOT_FONT_PX], ["pt", 4 / 3]]).get(match[2] ?? "px") ?? 1;
  return Number(match[1]) * factor;
}

describe("#323 2 深色：取值表 tokens.css", () => {
  it("#323 2 tokens.css 里 color-scheme: dark", () => {
    const tokens = readTokens();
    const schemes = tokens.colorScheme.map((v) => v.trim().toLowerCase().replace(/\s+/gu, " "));
    expect(schemes.at(-1), `color-scheme 声明：${JSON.stringify(schemes)}`).toMatch(/^(?:only dark|dark only|dark)$/u);
  });

  it.each(BG_TOKENS)("#323 2 %s 的相对亮度不超过 0.05", (name) => {
    const tokens = readTokens();
    const luminance = relativeLuminance(backgroundColor(tokens, name));
    expect(round(luminance), `${name}: ${tokenValue(tokens, name)}`).toBeLessThanOrEqual(MAX_BG_LUMINANCE);
  });

  it.each(TEXT_TOKENS.flatMap((text) => BG_TOKENS.map((bg) => [text, bg] as const)))(
    "#323 2 %s 对 %s 的对比度不低于 4.5:1",
    (text, bg) => {
      const tokens = readTokens();
      const background = backgroundColor(tokens, bg);
      const ratio = contrastRatio(composite(tokenColor(tokens, text), background), background);
      expect(ratio, `${text}: ${tokenValue(tokens, text)}，${bg}: ${tokenValue(tokens, bg)}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    },
  );

  it.each(STATUSES)("#323 2 --color-status-%s-fg 对它的 bg 对比度不低于 4.5:1", (status) => {
    const tokens = readTokens();
    const fgName = `--color-status-${status}-fg`;
    const bgName = `--color-status-${status}-bg`;
    const background = composite(tokenColor(tokens, bgName), backgroundColor(tokens, "--color-bg-surface"));
    const ratio = contrastRatio(composite(tokenColor(tokens, fgName), background), background);
    expect(ratio, `${fgName}: ${tokenValue(tokens, fgName)}，${bgName}: ${tokenValue(tokens, bgName)}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
  });

  it.each(STATUSES.flatMap((status) => BG_TOKENS.map((bg) => [status, bg] as const)))(
    "#698 --color-status-%s-fg 对 %s 的对比度不低于 4.5:1",
    (status, bg) => {
      const tokens = readTokens();
      const fgName = `--color-status-${status}-fg`;
      const background = backgroundColor(tokens, bg);
      const ratio = contrastRatio(composite(tokenColor(tokens, fgName), background), background);
      expect(ratio, `${fgName}: ${tokenValue(tokens, fgName)}，${bg}: ${tokenValue(tokens, bg)}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    },
  );
});

describe("#643 U6（决定第 78 条）：正文字号", () => {
  it("#643 --text-body 为 16px（rem 按根字号 16px 换算）", () => {
    const tokens = readTokens();
    const value = tokenValue(tokens, "--text-body");
    expect(toPx(value), `--text-body: ${value}`).toBe(EXPECTED_BODY_FONT_PX);
  });
});

describe("#703（决定第 87 条）：AI 回复和工单正文排版记号", () => {
  it("#703 正文色比 --color-text-primary 暗一档、高于 --color-text-muted，加粗为纯白", () => {
    const tokens = readTokens();
    const primaryLum = relativeLuminance(tokenColor(tokens, "--color-text-primary"));
    const proseBodyLum = relativeLuminance(tokenColor(tokens, "--color-prose-body"));
    const mutedLum = relativeLuminance(tokenColor(tokens, "--color-text-muted"));
    expect(proseBodyLum).toBeLessThan(primaryLum - 0.05);
    expect(proseBodyLum).toBeGreaterThan(mutedLum);
    expect(tokenColor(tokens, "--color-prose-strong")).toEqual(WHITE);
  });

  it("#703 正文行高 1.7、加粗字重 650、段距 14px、列表左缩进 24px、列表项间距 8px", () => {
    const tokens = readTokens();
    const spacingPx = toPx(tokenValue(tokens, "--spacing"));
    const mdCss = parseCss(readTextFile(new URL("../../shared/markdown/safe-markdown.css", import.meta.url)));
    const findMdDecl = (selector: string, property: string): string | undefined =>
      mdCss.declarations.find((d) => d.selector.split(",").map((s) => s.trim()).includes(selector) && d.property === property)?.value;
    const evalSpacingPx = (expr: string | undefined): number => {
      const m = /^calc\(var\(--spacing\)\s*\*\s*([\d.]+)\)$/u.exec(expr ?? "");
      return m !== null ? spacingPx * Number(m[1]) : Number.NaN;
    };
    expect(Number(tokenValue(tokens, "--leading-prose"))).toBe(1.7);
    expect(Number(tokenValue(tokens, "--font-weight-prose-strong"))).toBe(650);
    expect(evalSpacingPx((findMdDecl(".safe-markdown p", "margin") ?? "").replace(/^0\s+0\s+/u, ""))).toBe(14);
    expect(evalSpacingPx(findMdDecl(".safe-markdown ul", "padding-left"))).toBe(24);
    expect(evalSpacingPx(findMdDecl(".safe-markdown li + li", "margin-top"))).toBe(8);
  });
});
