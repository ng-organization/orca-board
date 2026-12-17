import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkHtmlText, checkStyleTokens, formatStyleTokenViolations, type StyleTokenViolation } from "./check-style-tokens.ts";
import { TOKENS_FILE_REL, checkCssDeclaration, checkCssText } from "./style-tokens-css.ts";
import { checkTsText } from "./style-tokens-ts.ts";

const TMP_PREFIX = join(tmpdir(), "orca-style-tokens-unit-");

async function withBoardDir<T>(
  files: Readonly<Record<string, string>>,
  run: (root: string) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(TMP_PREFIX);
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(root, ...relPath.split("/"));
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content, "utf8");
    }
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function summarize(violations: readonly StyleTokenViolation[]): string[] {
  return violations.map((v) => `${v.file}:${String(v.line)}:${v.value}`);
}

describe("style-tokens 颜色与字号 CSS 规则", () => {
  it("拦下全部颜色字面值（十六进制、全套颜色函数、命名颜色、渐变与 var 回退）", () => {
    const css = [
      ".a {",
      "  color: #abc;",
      "  background: #11223344;",
      "  border-color: hwb(120 10% 20%);",
      "  outline-color: lab(50% 40 59.5);",
      "  fill: lch(52% 72 50);",
      "  stroke: oklab(59% 0.1 0.1);",
      "  caret-color: oklch(60% 0.15 50);",
      "  accent-color: color(display-p3 1 0.5 0);",
      "  background-image: linear-gradient(135deg, var(--color-bg-page), rebeccapurple);",
      "  text-decoration-color: var(--color-accent, #ff0000);",
      "}",
    ].join("\n");
    const violations = checkCssText("apps/board/src/shared/a.css", css);
    expect(violations).toHaveLength(10);
    expect(violations.map((v) => v.line)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(violations.every((v) => v.message.includes("--color-*"))).toBe(true);
  });

  it("放行颜色关键字、url(#id)、字符串内容与合法 color-mix()", () => {
    const css = [
      ".ok {",
      "  color: transparent;",
      "  border-color: currentColor;",
      "  background-color: inherit;",
      "  outline-color: revert;",
      "  filter: url(#blur-id);",
      '  content: "red #123456";',
      "  background: color-mix(in srgb, var(--color-accent) 20%, transparent);",
      "  animation-name: snow;",
      "}",
    ].join("\n");
    expect(checkCssText("apps/board/src/shared/ok.css", css)).toEqual([]);
  });
});

describe("style-tokens 字号 CSS 规则", () => {
  it("校验 font-size 与 font 简写（含 font: inherit 与带字重前缀）", () => {
    expect(checkCssDeclaration("a.css", 1, "font-size", "var(--font-size-body)")).toEqual([]);
    expect(checkCssDeclaration("a.css", 1, "font-size", "initial")).toEqual([]);
    expect(checkCssDeclaration("a.css", 1, "font", "inherit")).toEqual([]);
    expect(checkCssDeclaration("a.css", 1, "font", "italic 600 var(--font-size-sm)/1.4 var(--font-mono)")).toEqual([]);

    const badFontSize = checkCssDeclaration("a.css", 2, "font-size", "var(--font-size-sm, 12px)");
    expect(badFontSize).toHaveLength(1);
    expect(badFontSize[0]?.message).toContain("--font-size-*");

    const badShorthand = checkCssDeclaration("a.css", 3, "font", "bold 14px sans-serif");
    expect(badShorthand).toHaveLength(1);
    expect(badShorthand[0]?.value).toBe("14px");

    const badSystemFont = checkCssDeclaration("a.css", 4, "font", "caption");
    expect(badSystemFont).toHaveLength(1);

    const varBeforeSize = checkCssDeclaration("a.css", 5, "font", "var(--font-weight-bold) 12px sans-serif");
    expect(varBeforeSize).toHaveLength(1);
    expect(varBeforeSize[0]?.value).toBe("12px");

    const varStyleWeightSize = checkCssDeclaration("a.css", 6, "font", "var(--font-style) 600 13px serif");
    expect(varStyleWeightSize).toHaveLength(1);
    expect(varStyleWeightSize[0]?.value).toBe("13px");

    expect(checkCssDeclaration("a.css", 7, "font", "var(--font-weight-bold) var(--font-size-sm) sans-serif")).toEqual([]);
    expect(checkCssDeclaration("a.css", 8, "font", "var(--font-size-sm) var(--font-mono, monospace)")).toEqual([]);

    const badSizeVarWithFamilyVar = checkCssDeclaration(
      "a.css", 9, "font", "var(--font-size-sm, 12px) var(--font-mono, monospace)",
    );
    expect(badSizeVarWithFamilyVar).toHaveLength(1);
    expect(badSizeVarWithFamilyVar[0]?.value).toBe("var(--font-size-sm, 12px)");
  });
});

describe("style-tokens 间距 CSS 规则", () => {
  it("校验间距逻辑属性、calc() 纯数字系数与禁止 env()", () => {
    const allowed = [
      ".ok {",
      "  padding-inline: var(--space-md) 0;",
      "  margin-block-start: auto;",
      "  row-gap: var(--space-sm);",
      "  column-gap: unset;",
      "  margin-left: calc(-1 * var(--space-2));",
      "  padding-top: calc((var(--space-1) + var(--space-2)) / 2);",
      "  gap: calc(0.5 * var(--space-md));",
      "}",
    ].join("\n");
    expect(checkCssText("apps/board/src/shared/space.css", allowed)).toEqual([]);

    const bad = [
      ".bad {",
      "  padding-inline: 8px;",
      "  row-gap: 4px;",
      "  margin-left: calc(var(--space-2) + 4px);",
      "  padding-bottom: calc(var(--space-md) + env(safe-area-inset-bottom));",
      "  padding-top: calc();",
      "  gap: var(--space-sm, 6px);",
      "}",
    ].join("\n");
    const violations = checkCssText("apps/board/src/shared/space.css", bad);
    expect(violations.map((v) => v.line)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(violations.every((v) => v.message.includes("--space-*"))).toBe(true);
    expect(violations[3]?.message).toContain("env() 这类请放进取值表");
  });
});

describe("style-tokens TS/TSX 与 HTML 规则", () => {
  it("检查内联样式、DOM style、自定义属性、多行字符串颜色，同时不误报注释与普通文案", () => {
    const tsx = [
      "// 见 #205 与 rgb(1, 2, 3)",
      'import "./tokens.css";',
      'const label = "red white https://example.com/#fff choose a color (ok)";',
      "const multiline = `ok\n  #1a2b3c`;",
      "const boxStyle = { paddingTop: 6, marginInline: 0 };",
      "export function Card({ active }: { active: boolean }) {",
      "  return (",
      '    <div style={boxStyle}>',
      '      <span style={{ color: active ? "red" : "var(--color-text-primary)", fontSize: "var(--font-size-body)" }} />',
      '      <p style={{ "--local-gap": "4px", margin: `${active ? 1 : 2}px` }}>{label}{multiline}</p>',
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const violations = checkTsText("apps/board/src/agents/Card.tsx", tsx);
    expect(summarize(violations)).toEqual([
      "apps/board/src/agents/Card.tsx:6:6",
      "apps/board/src/agents/Card.tsx:10:red",
      "apps/board/src/agents/Card.tsx:11:--local-gap",
      "apps/board/src/agents/Card.tsx:11:`${active ? 1 : 2}px`",
      "apps/board/src/agents/Card.tsx:5:#1a2b3c",
    ]);
  });
});

describe("style-tokens TS/TSX 断言、插值与分作用域规则", () => {
  it("插值模板里的颜色函数、类型断言与逻辑表达式内联样式、同名分作用域常量都能准确拦下", () => {
    const tsx = [
      "import type { CSSProperties } from 'react';",
      "const a = 0.5; const h = 120; const cond = true; const x = undefined as number | undefined;",
      "const bg = `rgba(0, 0, 0, ${a})`;",
      "const border = `1px solid hsl(${h} 50% 50%)`;",
      "const safeIssue = `工单 #${h}`;",
      "export function First() {",
      "  const s = { padding: 4 } as const;",
      "  return <div style={s}>{bg}{border}{safeIssue}</div>;",
      "}",
      "export function Second() {",
      "  const s = { padding: 0 };",
      "  const sat = { margin: 8 } satisfies CSSProperties;",
      "  return (",
      "    <div style={s}>",
      "      <div style={sat} />",
      "      <span style={{ padding: 4 as const, marginBottom: 10 satisfies number, marginTop: x ?? 6 }} />",
      '      <span style={{ gap: (x ? undefined : undefined) || "8px" }} />',
      "      <span style={cond && { padding: 4 }} />",
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const violations = checkTsText("apps/board/src/agents/Review.tsx", tsx);
    expect(violations.map((v) => `${String(v.line)}:${v.value}`).sort()).toEqual([
      "12:8",
      "16:10",
      "16:4",
      "16:6",
      "17:8px",
      "18:4",
      "3:rgba(0, 0, 0, ${...})",
      "4:hsl(${...} 50% 50%)",
      "7:4",
    ]);
  });
});

describe("style-tokens HTML 规则", () => {
  it("检查 HTML 的 <style>、内联 style 与 <script>，跳过 HTML 注释", () => {
    const html = [
      "<!doctype html>",
      "<html>",
      "  <head>",
      "    <!-- <style>.ignored { color: #fff; }</style> -->",
      "    <style>",
      "      .banner { color: #123456; padding: 4px; }",
      "    </style>",
      "  </head>",
      '  <body style="margin-top: 8px; background: transparent">',
      '    <script>const accent = "hsl(10 20% 30%)";</script>',
      "  </body>",
      "</html>",
    ].join("\n");
    const violations = checkHtmlText("apps/board/index.html", html);
    expect(summarize(violations)).toEqual([
      "apps/board/index.html:6:#123456",
      "apps/board/index.html:6:4px",
      "apps/board/index.html:9:8px",
      "apps/board/index.html:10:hsl(10 20% 30%)",
    ]);
  });
});

describe("checkStyleTokens 目录遍历与过滤", () => {
  it("跳过取值表、测试文件、node_modules 与非看板目录，一次列全所有违规并格式化", async () => {
    await withBoardDir(
      {
        [TOKENS_FILE_REL]: ":root {\n  --color-bg-page: #101114;\n  --space-md: 8px;\n}\n",
        "apps/board/src/shared/panel.css": ".p {\n  color: #123456;\n  padding: 4px;\n}\n",
        "apps/board/src/agents/Agent.test.tsx": 'export const c = "#123456";\n',
        "apps/board/src/agents/agent-test-fixture.ts": 'export const c = "#123456";\n',
        "apps/board/src/testing/helper.ts": 'export const c = "#123456";\n',
        "apps/board/node_modules/pkg/a.css": ".x { color: #123456; }\n",
        "apps/server/src/index.ts": 'export const c = "#123456";\n',
      },
      async (root) => {
        const violations = await checkStyleTokens(root);
        expect(summarize(violations)).toEqual([
          "apps/board/src/shared/panel.css:2:#123456",
          "apps/board/src/shared/panel.css:3:4px",
        ]);
        const formatted = formatStyleTokenViolations(violations);
        expect(formatted).toContain("apps/board/src/shared/panel.css:2:");
        expect(formatted).toContain("apps/board/src/shared/panel.css:3:");
      },
    );
  });

  it("目录里没有 apps/board 时抛出明确错误而非静默通过", async () => {
    await withBoardDir({ "README.md": "empty\n" }, async (root) => {
      await expect(checkStyleTokens(root)).rejects.toThrow("找不到看板目录");
    });
  });
});

describe("style-tokens Tailwind @apply、方括号值与间距倍数规则", () => {
  it("拦截 CSS @apply、TSX/HTML 方括号任意值、任意属性与非法间距倍数，放行合法语法与选择器", () => {
    const css = [".a {", "  @apply flex p-2;", "  @apply hover:p-[3px] gap-7;", "}"].join("\n");
    expect(summarize(checkCssText("apps/board/src/a.css", css))).toEqual(["apps/board/src/a.css:3:hover:p-[3px]", "apps/board/src/a.css:3:gap-7"]);
    const tsx = [
      'const sel = \'meta[name="theme-color"] [role="tab"][aria-selected="true"]\';',
      'const ok = "p-0 p-px p-0.5 p-1 p-1.5 p-2 p-3 p-4 p-6 p-8 m-auto space-x-reverse w-(--size-col) [display:flex]";',
      'const bad1 = "[&>svg]:hover:-m-[4px] bg-[red]/50 !px-10 p-2.5";',
      'const bad2 = "hover:[color:red] [padding:4px_8px]";',
      "export function Demo({ n }: { n: number }) {",
      '  return <div className={`flex p-[${n}px]`}>{sel}{ok}{bad1}{bad2}</div>;',
      "}",
    ].join("\n");
    expect(summarize(checkTsText("apps/board/src/Demo.tsx", tsx))).toEqual([
      "apps/board/src/Demo.tsx:3:[&>svg]:hover:-m-[4px]", "apps/board/src/Demo.tsx:3:bg-[red]/50",
      "apps/board/src/Demo.tsx:3:!px-10", "apps/board/src/Demo.tsx:3:p-2.5",
      "apps/board/src/Demo.tsx:4:red", "apps/board/src/Demo.tsx:4:4px",
      "apps/board/src/Demo.tsx:4:8px", "apps/board/src/Demo.tsx:6:p-[${...}px]",
    ]);
    const html = '<div class="flex p-2"></div>\n<div class="p-5 bg-[blue]"></div>';
    expect(summarize(checkHtmlText("apps/board/index.html", html))).toEqual(["apps/board/index.html:2:p-5", "apps/board/index.html:2:bg-[blue]"]);
  });
});

describe("style-tokens Tailwind 斜杠方括号、@apply 块注释与动态变体边界", () => {
  it("拦截斜杠方括号任意修饰符、@apply 无换行块注释粘连与大小写、动态变体插值及 scroll-pbs/mbe 越界", () => {
    const css = [".a {", "  @apply flex/*c*/p-5;", "  @apply flex/*c*/[padding:3px];", "  @APPLY p-[3px];", "  @apply flex /*\n*/ gap-7;", "}"].join("\n");
    expect(summarize(checkCssText("apps/board/src/b.css", css))).toEqual([
      "apps/board/src/b.css:2:p-5", "apps/board/src/b.css:3:3px", "apps/board/src/b.css:4:p-[3px]", "apps/board/src/b.css:6:gap-7",
    ]);
    const tsx = [
      'const ok = "bg-accent/50 w-1/2 text-body/tight bg-(--color-accent)/50 scroll-pbs-2 scroll-mbe-auto apps/board/[id] https://example.com/[id]";',
      'const slashBad = "text-body/[18px] bg-accent/[0.5] bg-(--color-accent)/[0.5] hover:text-body/[18px] hover:bg-accent/[0.5] -tracking-tight/[2px]";',
      'const scrollBad = "scroll-pbs-5 scroll-mbe-5";',
      "export function Dyn({ v }: { v: string }) {",
      '  return <div className={`${v}:p-[13px] ${v}:p-5`}>{ok}{slashBad}{scrollBad}</div>;',
      "}",
    ].join("\n");
    expect(summarize(checkTsText("apps/board/src/Dyn.tsx", tsx))).toEqual([
      "apps/board/src/Dyn.tsx:2:text-body/[18px]", "apps/board/src/Dyn.tsx:2:bg-accent/[0.5]",
      "apps/board/src/Dyn.tsx:2:bg-(--color-accent)/[0.5]", "apps/board/src/Dyn.tsx:2:hover:text-body/[18px]",
      "apps/board/src/Dyn.tsx:2:hover:bg-accent/[0.5]", "apps/board/src/Dyn.tsx:2:-tracking-tight/[2px]",
      "apps/board/src/Dyn.tsx:3:scroll-pbs-5", "apps/board/src/Dyn.tsx:3:scroll-mbe-5",
      "apps/board/src/Dyn.tsx:5:${...}:p-[13px]", "apps/board/src/Dyn.tsx:5:${...}:p-5",
    ]);
  });
});
