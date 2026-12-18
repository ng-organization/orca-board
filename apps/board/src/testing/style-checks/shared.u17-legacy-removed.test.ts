import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { formatBoardShellClassName } from "../../pairing/shell/visual-viewport.ts";
import { listFilesByExtension, readTextFile, readTextFileIfExists } from "./board-files-test-fixture.ts";
import { parseCss, resolveVars } from "./css-declarations-test-fixture.ts";
import { scanScript } from "./source-scan-test-fixture.ts";
import {
  auditStandaloneDvhOverrides,
  DVH_VALUE_RE,
  loadStylesCascadeDeclarations,
  resolveCascadePropertyValue,
  type CascadeDeclarationEntry,
  type ViewportMediaContext,
} from "./standalone-dvh-test-fixture.ts";

// #656 U17：删旧 CSS 和旧记号名（照 ADR 0025 约束 6、9）。
// 只读外面看得到的静态事实：tokens.css 的声明、src 下现存文件、styles.css 连同它本地 @import 的整条样式级联。
const SRC_URL = new URL("../../", import.meta.url);
const STYLES_URL = new URL("../../styles.css", import.meta.url);
const TOKENS_URL = new URL("../../shared/tokens.css", import.meta.url);
const ROOT_FONT_PX = 16;
const MIN_TYPABLE_FONT_PX = 16;

const LEGACY_GROUP_PREFIXES = ["--font-size-", "--line-height-", "--space-"] as const;
const KEPT_SAFE_AREA_TOKENS = ["--space-safe-bottom", "--space-safe-top"] as const;
const KEPT_NEW_TOKENS = [
  "--text-body",
  "--text-project",
  "--text-agent",
  "--text-caption",
  "--leading-tight",
  "--leading-body",
  "--leading-prose",
  "--spacing",
] as const;

const LEGACY_CSS_FILES = [
  "agents/sidebar/agents.css",
  "conversation/messages/messages.css",
  "conversation/pin/terminal-pin.css",
  "conversation/rename/agent-rename.css",
  "gh/issues/issues.css",
  "shared/shell/board-shell.css",
  "shared/shell/detail-view.css",
  "shared/shell/disclosure-chevron.css",
  "shared/shell/narrow-mobile.css",
  "shared/shell/narrow-tablet.css",
  "shared/shell/sidebar-rows.css",
  "terminals/tree/plain-terminals.css",
  "terminals/tree/terminal-tree-parts.css",
] as const;
const ALLOWED_CSS_FILES: ReadonlySet<string> = new Set([
  "styles.css",
  "shared/tokens.css",
  "agents/shell/shell-drawer.css",
  "terminals/screen/terminal-screen.css",
]);
const MARKDOWN_CSS_NAME_RE = /markdown/iu;

// var(--name[, fallback]) 和 Tailwind v4 的简写 utility-(--name) / utility-(type:--name) 编译后都是 var(--name)。
const LEGACY_TOKEN_REF_RE = /\((?:[a-z-]+:)?\s*(--(?:font-size|line-height|space)-[\w-]+)/gu;
const IMPORT_PATH_RE = /^@import\s+(?:url\(\s*)?["']([^"']+)["']/iu;
const LAYER_AT_RULE_RE = /^@layer\b/iu;
const REM_IN_MEDIA_RE = /\d+(?:\.\d+)?rem\b/gu;
const PX_OR_REM_RE = /^(\d+(?:\.\d+)?)(px|rem)$/u;
// 只借夹具的媒体条件判断：把选择器换成同一个占位，让 resolveCascadePropertyValue 只看 @media 是否成立。
const ANY_SELECTOR = "*";

const MOBILE_390: ViewportMediaContext = { viewportWidthPx: 390, displayMode: "browser" };
const MOBILE_767: ViewportMediaContext = { viewportWidthPx: 767, displayMode: "browser" };
const TABLET_768: ViewportMediaContext = { viewportWidthPx: 768, displayMode: "browser" };

type DomDoc = Window["document"];
type DomElement = ReturnType<DomDoc["createElement"]>;

function tokenDeclarations(): readonly { readonly property: string; readonly value: string; readonly atRules: readonly string[] }[] {
  return parseCss(readTextFile(TOKENS_URL)).declarations.filter(
    (d) => d.property.startsWith("--") && !d.property.endsWith("*"),
  );
}

function unconditionalTokenMap(): ReadonlyMap<string, string> {
  return new Map(
    tokenDeclarations()
      .filter((d) => !d.atRules.some((rule) => rule.startsWith("@media")))
      .map((d) => [d.property, d.value]),
  );
}

function isProductionSource(relativePath: string): boolean {
  return !relativePath.includes(".test.") && !`/${relativePath}`.includes("/testing/") && !relativePath.includes("-test-fixture.");
}

function styleTextsOf(relativePath: string, source: string): readonly string[] {
  if (relativePath.endsWith(".css")) {
    const parsed = parseCss(source);
    return [...parsed.declarations.map((d) => d.value), ...parsed.atRules.map((rule) => rule.prelude)];
  }
  return scanScript(source).strings.map((chunk) => chunk.text);
}

function findLegacyTokenRefs(relativePath: string, source: string): readonly string[] {
  const allowed: ReadonlySet<string> = new Set(KEPT_SAFE_AREA_TOKENS);
  const found: string[] = [];
  for (const text of styleTextsOf(relativePath, source)) {
    for (const match of text.matchAll(LEGACY_TOKEN_REF_RE)) {
      const name = match[1] ?? "";
      if (!allowed.has(name)) found.push(`${relativePath}: ${name}`);
    }
  }
  return found;
}

function localImportUrls(): readonly string[] {
  return parseCss(readTextFile(STYLES_URL))
    .atRules.map((rule) => IMPORT_PATH_RE.exec(rule.prelude.trim())?.[1])
    .filter((path): path is string => path?.startsWith(".") === true)
    .map((path) => new URL(path, STYLES_URL).href);
}

function loadFullCascade(): readonly CascadeDeclarationEntry[] {
  const stylesCss = readTextFile(STYLES_URL);
  const own = parseCss(stylesCss).declarations.map((declaration) => ({ filePath: "./styles.css", declaration }));
  return [...loadStylesCascadeDeclarations(stylesCss, STYLES_URL), ...own];
}

function normalizeAtRules(atRules: readonly string[]): readonly string[] {
  return atRules
    .filter((rule) => !LAYER_AT_RULE_RE.test(rule.trim()))
    .map((rule) => rule.replace(REM_IN_MEDIA_RE, (rem) => `${String(Number.parseFloat(rem) * ROOT_FONT_PX)}px`));
}

function appliesAt(entry: CascadeDeclarationEntry, context: ViewportMediaContext): boolean {
  const probe = {
    filePath: entry.filePath,
    declaration: { ...entry.declaration, selector: ANY_SELECTOR, atRules: normalizeAtRules(entry.declaration.atRules) },
  };
  return resolveCascadePropertyValue([probe], context, [ANY_SELECTOR], entry.declaration.property) !== undefined;
}

function selectorMatches(el: DomElement, selector: string): boolean {
  // @keyframes 里的 "50%" 这类选择器 happy-dom 会抛错；调用方先用 appliesAt 滤掉了非 @media/@layer 块里的声明。
  return selector.trim().length > 0 && el.matches(selector);
}

function lastAppliedValue(
  cascade: readonly CascadeDeclarationEntry[],
  el: DomElement,
  context: ViewportMediaContext,
  property: string,
): string | undefined {
  return cascade
    .filter((e) => e.declaration.property === property && appliesAt(e, context) && selectorMatches(el, e.declaration.selector))
    .at(-1)?.declaration.value;
}

function toPx(value: string): number {
  const match = PX_OR_REM_RE.exec(value.trim());
  if (match === null) return Number.NaN;
  return Number(match[1]) * (match[2] === "rem" ? ROOT_FONT_PX : 1);
}

async function withDocument(run: (doc: DomDoc) => void): Promise<void> {
  const win = new Window();
  try {
    run(win.document);
  } finally {
    await win.happyDOM.abort();
  }
}

function appendProbe(doc: DomDoc, tag: string, attrs: Readonly<Record<string, string>>): DomElement {
  const el = doc.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) el.setAttribute(key, val);
  doc.body.appendChild(el);
  return el;
}

describe("#656 U17 验收 1（tokens.css 不再包含三组旧记号名，保留安全区变量）", () => {
  it("#656 U17 验收 1（tokens.css 不再包含三组旧记号名，保留安全区变量）", () => {
    const names = [...new Set(tokenDeclarations().map((d) => d.property))];
    expect(names.filter((name) => name.startsWith("--font-size-")), "tokens.css 里的 --font-size-* 声明").toEqual([]);
    expect(names.filter((name) => name.startsWith("--line-height-")), "tokens.css 里的 --line-height-* 声明").toEqual([]);
    expect(
      names.filter((name) => name.startsWith("--space-")).sort((a, b) => a.localeCompare(b)),
      "tokens.css 里的 --space-* 声明只许剩安全区两条",
    ).toEqual([...KEPT_SAFE_AREA_TOKENS]);
    expect(KEPT_NEW_TOKENS.filter((name) => !names.includes(name)), "新记号缺失").toEqual([]);
  });
});

describe("#656 U17 验收 2（看板生产源码中无三组旧记号名的 var() 引用）", () => {
  it("#656 U17 验收 2（看板生产源码中无三组旧记号名的 var() 引用）", () => {
    const files = [".css", ".ts", ".tsx"]
      .flatMap((extension) => listFilesByExtension(SRC_URL, extension))
      .filter((file) => isProductionSource(file.relativePath));
    expect(files.map((file) => file.relativePath)).toContain("styles.css");
    const offenders = files.flatMap((file) => findLegacyTokenRefs(file.relativePath, readTextFile(file.url)));
    expect(offenders, `不许再 var() 引用 ${LEGACY_GROUP_PREFIXES.join("、")}（安全区两条除外）`).toEqual([]);
  });
});

describe("#656 U17 验收 3（旧 CSS 文件已清除且 styles.css 不再引用旧 CSS）", () => {
  it("#656 U17 验收 3（旧 CSS 文件已清除且 styles.css 不再引用旧 CSS）", () => {
    const stillPresent = LEGACY_CSS_FILES.filter((path) => readTextFileIfExists(new URL(path, SRC_URL)) !== undefined);
    expect(stillPresent, "这些旧 CSS 文件还在 apps/board/src/").toEqual([]);

    const imported = new Set(localImportUrls());
    const stillImported = LEGACY_CSS_FILES.filter((path) => imported.has(new URL(path, SRC_URL).href));
    expect(stillImported, "styles.css 还在 @import 这些旧 CSS").toEqual([]);

    const extras = listFilesByExtension(SRC_URL, ".css")
      .map((file) => file.relativePath)
      .filter((path) => !ALLOWED_CSS_FILES.has(path));
    const notMarkdown = extras.filter((path) => !MARKDOWN_CSS_NAME_RE.test(path.split("/").at(-1) ?? ""));
    expect(notMarkdown, "白名单外的 .css 文件").toEqual([]);
    expect(extras.length, `Markdown 排版样式文件最多 1 份：${extras.join("、")}`).toBeLessThanOrEqual(1);
  });
});

describe("#656 U17 验收 4（#603 手机输入框 >=16px 与 #613 独立窗口 100vh 规则已迁留且不依赖旧记号名）", () => {
  it("#656 U17 验收 4（#603）：< 768px 下 input、textarea、select、[contenteditable] 有改用新字号记号且不小于 16px 的 font-size 规则", async () => {
    const cascade = loadFullCascade();
    const tokens = unconditionalTokenMap();
    const mobileFontSizes = cascade.filter(
      (e) =>
        e.declaration.property === "font-size" &&
        appliesAt(e, MOBILE_390) &&
        appliesAt(e, MOBILE_767) &&
        !appliesAt(e, TABLET_768),
    );

    await withDocument((doc) => {
      const probes: readonly [string, DomElement][] = [
        ["input", appendProbe(doc, "input", {})],
        ["input[type=text]", appendProbe(doc, "input", { type: "text" })],
        ["textarea", appendProbe(doc, "textarea", {})],
        ["select", appendProbe(doc, "select", {})],
        ["[contenteditable]", appendProbe(doc, "div", { contenteditable: "true" })],
      ];
      for (const [label, el] of probes) {
        const values = mobileFontSizes
          .filter((e) => selectorMatches(el, e.declaration.selector))
          .map((e) => e.declaration.value);
        expect(values.length, `${label} 在 < 768px 下没有 font-size 规则`).toBeGreaterThan(0);
        expect(values.filter((value) => value.includes("--font-size-")), `${label} 仍用旧字号记号`).toEqual([]);
        const okValues = values.filter(
          (value) => value.includes("var(--text-") && toPx(resolveVars(value, tokens)) >= MIN_TYPABLE_FONT_PX,
        );
        expect(okValues, `${label} 的 < 768px font-size 取值 ${JSON.stringify(values)} 里没有解析为 >= 16px 的 --text-* 记号`).not.toEqual([]);
      }
    });
  });

  it("#656 U17 验收 4（#613）：独立窗口/全屏下 100vh 覆盖规则与 html/body 锁视口规则仍在现存样式表中生效", async () => {
    const violations = listFilesByExtension(SRC_URL, ".css").flatMap(
      (file) => auditStandaloneDvhOverrides(file.relativePath, parseCss(readTextFile(file.url)).declarations).violations,
    );
    expect(violations, "现存样式表里每条 dvh 都要有后写的独立窗口/全屏 vh 覆盖").toEqual([]);

    const cascade = loadFullCascade();
    await withDocument((doc) => {
      const shell = doc.createElement("div");
      shell.className = formatBoardShellClassName({ detailOpen: true, keyboardOpen: false, offline: false });
      doc.body.appendChild(shell);
      for (const [label, el] of [["html", doc.documentElement], ["body", doc.body]] as const) {
        expect(lastAppliedValue(cascade, el, MOBILE_390, "height"), `${label} height（390px）`).toBe("100%");
        expect(lastAppliedValue(cascade, el, MOBILE_390, "overflow"), `${label} overflow（390px）`).toBe("hidden");
        expect(lastAppliedValue(cascade, el, MOBILE_390, "overscroll-behavior"), `${label} overscroll-behavior（390px）`).toBe("none");
        for (const displayMode of ["standalone", "fullscreen"] as const) {
          const ctx: ViewportMediaContext = { viewportWidthPx: 390, displayMode };
          for (const property of ["height", "max-height"] as const) {
            const value = lastAppliedValue(cascade, el, ctx, property) ?? "";
            expect(value, `${label} ${property}（390px ${displayMode}）`).toContain("100vh");
            expect(value, `${label} ${property}（390px ${displayMode}）`).not.toMatch(DVH_VALUE_RE);
          }
        }
      }
    });
  });
});
