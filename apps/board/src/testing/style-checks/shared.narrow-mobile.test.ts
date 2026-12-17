import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { listFilesByExtension, readTextFile } from "./board-files-test-fixture.ts";
import { parseCss } from "./css-declarations-test-fixture.ts";
import {
  auditStandaloneDvhOverrides,
  DVH_VALUE_RE,
  loadStylesCascadeDeclarations,
  resolveCascadePropertyValue,
} from "./standalone-dvh-test-fixture.ts";

const BOARD_SHELL_CSS = readTextFile(new URL("../../shared/shell/board-shell.css", import.meta.url));
const NARROW_TABLET_CSS = readTextFile(new URL("../../shared/shell/narrow-tablet.css", import.meta.url));
const NARROW_MOBILE_CSS = readTextFile(new URL("../../shared/shell/narrow-mobile.css", import.meta.url));
const SIDEBAR_ROWS_CSS = readTextFile(new URL("../../shared/shell/sidebar-rows.css", import.meta.url));
const STYLES_CSS = readTextFile(new URL("../../styles.css", import.meta.url));
const INDEX_HTML = readTextFile(new URL("../../../index.html", import.meta.url));
const STANDALONE_MEDIA = "@media (display-mode: standalone), (display-mode: fullscreen)";

const NON_TEXT_INPUT_TYPES = [
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
] as const;

function findMobileTypableRuleSelector(): string {
  const parsed = parseCss(NARROW_MOBILE_CSS);
  const matches = parsed.declarations.filter(
    (d) =>
      d.property === "font-size" &&
      d.value === "var(--font-size-xl)" &&
      d.atRules.includes("@media (max-width: 767px)"),
  );
  expect(matches).toHaveLength(1);
  return matches[0]?.selector ?? "";
}

type DomDoc = Window["document"];
type DomElement = ReturnType<DomDoc["createElement"]>;

function createProbe(doc: DomDoc, tag: string, attrs: Readonly<Record<string, string>>): DomElement {
  const el = doc.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    el.setAttribute(key, val);
  }
  return el;
}

function buildTypableProbes(doc: DomDoc): readonly [string, DomElement][] {
  return [
    ["input(default)", createProbe(doc, "input", {})],
    ["input[type=text]", createProbe(doc, "input", { type: "text" })],
    ["input[type=search]", createProbe(doc, "input", { type: "search" })],
    ["input[type=email]", createProbe(doc, "input", { type: "email" })],
    ["input[type=password]", createProbe(doc, "input", { type: "password" })],
    ["input[type=tel]", createProbe(doc, "input", { type: "tel" })],
    ["input[type=url]", createProbe(doc, "input", { type: "url" })],
    ["input[type=number]", createProbe(doc, "input", { type: "number" })],
    ["input.agent-rename-input", createProbe(doc, "input", { type: "text", class: "agent-rename-input" })],
    ["textarea", createProbe(doc, "textarea", {})],
    ["textarea.composer-textarea", createProbe(doc, "textarea", { class: "composer-textarea" })],
    ["textarea.composer-textarea--measure", createProbe(doc, "textarea", { class: "composer-textarea composer-textarea--measure" })],
    ["select", createProbe(doc, "select", {})],
    ["select.sidebar-project-filter-select", createProbe(doc, "select", { class: "sidebar-project-filter-select" })],
    ["div[contenteditable=true]", createProbe(doc, "div", { contenteditable: "true" })],
    ["div[contenteditable='']", createProbe(doc, "div", { contenteditable: "" })],
    ["div[contenteditable=plaintext-only]", createProbe(doc, "div", { contenteditable: "plaintext-only" })],
  ];
}

function buildExcludedProbes(doc: DomDoc): readonly [string, DomElement][] {
  return [
    ...NON_TEXT_INPUT_TYPES.map((type): [string, DomElement] => [
      `input[type=${type}]`,
      createProbe(doc, "input", { type }),
    ]),
    ["div[contenteditable=false]", createProbe(doc, "div", { contenteditable: "false" })],
    ["button", createProbe(doc, "button", { type: "button" })],
  ];
}

describe("#603 narrow-mobile typable control font-size guard", () => {
  it("loads narrow-mobile.css last in styles.css and removes redundant question input overrides", () => {
    const imports = parseCss(STYLES_CSS)
      .atRules.filter((rule) => rule.prelude.startsWith("@import"))
      .map((rule) => rule.prelude);
    expect(imports.at(-1)).toBe('@import "./shared/shell/narrow-mobile.css"');
    expect(NARROW_MOBILE_CSS).not.toContain(".question-text-input");
    expect(NARROW_MOBILE_CSS).not.toContain(".question-textarea");
  });

  it("matches all typable inputs, textareas, selects, and contenteditable elements while excluding non-text inputs", async () => {
    const selector = findMobileTypableRuleSelector();
    for (const nonTextType of NON_TEXT_INPUT_TYPES) {
      expect(selector).toContain(`[type="${nonTextType}" i]`);
    }
    expect(selector).toContain('[contenteditable="false" i]');

    const win = new Window();
    try {
      const doc = win.document;
      const host = doc.createElement("div");
      doc.body.appendChild(host);
      const typableProbes = buildTypableProbes(doc);
      const excludedProbes = buildExcludedProbes(doc);
      for (const [, el] of [...typableProbes, ...excludedProbes]) {
        host.appendChild(el);
      }

      const unmatchedTypable = typableProbes.filter(([, el]) => !el.matches(selector)).map(([label]) => label);
      const matchedExcluded = excludedProbes.filter(([, el]) => el.matches(selector)).map(([label]) => label);
      expect(unmatchedTypable).toEqual([]);
      expect(matchedExcluded).toEqual([]);
    } finally {
      await win.happyDOM.abort();
    }
  });

  it("keeps apps/board/index.html viewport meta free of maximum-scale and user-scalable=no", async () => {
    const win = new Window();
    try {
      const doc = new win.DOMParser().parseFromString(INDEX_HTML, "text/html");
      const metas = Array.from(doc.querySelectorAll('meta[name="viewport"]'));
      expect(metas.length).toBeGreaterThanOrEqual(1);
      for (const meta of metas) {
        const content = meta.getAttribute("content") ?? "";
        expect(content.trim().length).toBeGreaterThan(0);
        expect(content).not.toMatch(/maximum-scale/iu);
        expect(content).not.toMatch(/user-scalable\s*=\s*(?:no|0)\b/iu);
      }
    } finally {
      await win.happyDOM.abort();
    }
  });
});

describe("#613 board-shell detail-open min-height reset", () => {
  it("resets .board-shell--detail-open min-height to 0 after .board-shell in default and standalone rules", () => {
    const minHeights = parseCss(BOARD_SHELL_CSS).declarations.filter((d) => d.property === "min-height");
    const baseShell = minHeights.find((d) => d.selector === ".board-shell" && d.atRules.length === 0);
    const baseDetail = minHeights.find((d) => d.selector === ".board-shell--detail-open" && d.atRules.length === 0);
    const pwaShell = minHeights.find((d) => d.selector === ".board-shell" && d.atRules.includes(STANDALONE_MEDIA));
    const pwaDetail = minHeights.find(
      (d) => d.selector === ".board-shell--detail-open" && d.atRules.includes(STANDALONE_MEDIA),
    );

    expect(baseShell?.value).toBe("100dvh");
    expect(baseDetail?.value).toBe("0");
    expect((baseDetail?.line ?? 0) > (baseShell?.line ?? Infinity)).toBe(true);
    expect(pwaShell?.value).toBe("100vh");
    expect(pwaDetail?.value).toBe("0");
    expect((pwaDetail?.line ?? 0) > (pwaShell?.line ?? Infinity)).toBe(true);
  });

  it("uses overflow-x: clip on .board-shell and .board-detail-stage so sticky overview elements are not trapped in an implicit scroll container", () => {
    const declarations = parseCss(BOARD_SHELL_CSS).declarations;
    const shellOverflowX = declarations.find(
      (d) => d.selector === ".board-shell" && d.atRules.length === 0 && d.property === "overflow-x",
    );
    const stageOverflowX = declarations.find(
      (d) => d.selector === ".board-detail-stage" && d.atRules.length === 0 && d.property === "overflow-x",
    );
    const detailOpenOverflow = declarations.find(
      (d) => d.selector === ".board-shell--detail-open" && d.atRules.length === 0 && d.property === "overflow",
    );

    expect(shellOverflowX?.value).toBe("clip");
    expect(stageOverflowX?.value).toBe("clip");
    expect(detailOpenOverflow?.value).toBe("hidden");
  });
});

describe("#641/#613 standalone 100vh guard for ShellDrawer and .board-sidebar", () => {
  it("keeps ShellDrawer free of bare dvh and overrides every board-shell.css dvh rule (including .board-sidebar) to vh in standalone mode", () => {
    const shellDrawerTsx = readTextFile(new URL("../../agents/shell/ShellDrawer.tsx", import.meta.url));
    const shellDrawerCss = readTextFile(new URL("../../agents/shell/shell-drawer.css", import.meta.url));
    expect(shellDrawerTsx).not.toMatch(/(?:^|[^A-Za-z])dvh\b/iu);
    expect(shellDrawerCss).not.toMatch(/(?:^|[^A-Za-z])dvh\b/iu);
    expect(shellDrawerTsx).toMatch(/\bh-full\b/u);
    expect(shellDrawerTsx).toMatch(/\bmax-h-full\b/u);

    const declarations = parseCss(BOARD_SHELL_CSS).declarations;
    const baseSidebarMaxHeight = declarations.find(
      (d) => d.selector === ".board-sidebar" && d.atRules.length === 0 && d.property === "max-height",
    );
    const pwaSidebarMaxHeight = declarations.find(
      (d) => d.selector === ".board-sidebar" && d.atRules.includes(STANDALONE_MEDIA) && d.property === "max-height",
    );
    expect(baseSidebarMaxHeight?.value).toContain("100dvh");
    expect(pwaSidebarMaxHeight?.value).toContain("100vh");
    expect(pwaSidebarMaxHeight?.value).not.toContain("dvh");
    expect((pwaSidebarMaxHeight?.line ?? 0) > (baseSidebarMaxHeight?.line ?? Infinity)).toBe(true);

    const baseDvhDecls = declarations.filter((d) => d.atRules.length === 0 && /(?:^|[^A-Za-z])dvh\b/iu.test(d.value));
    expect(baseDvhDecls.length).toBeGreaterThanOrEqual(5);
    for (const baseDecl of baseDvhDecls) {
      const pwaOverride = declarations.find(
        (d) =>
          d.selector === baseDecl.selector &&
          d.property === baseDecl.property &&
          d.atRules.includes(STANDALONE_MEDIA),
      );
      expect(pwaOverride, `missing standalone vh override for ${baseDecl.selector} ${baseDecl.property}`).toBeDefined();
      expect(pwaOverride?.value).toContain("100vh");
      expect(pwaOverride?.value).not.toContain("dvh");
      expect((pwaOverride?.line ?? 0) > baseDecl.line).toBe(true);
    }
  });
});

describe("#690 standalone 100vh guard across all board CSS and styles.css cascade", () => {
  it("requires every dvh declaration across apps/board/src/**/*.css to have a later standalone/fullscreen vh override preserving its media conditions", () => {
    const cssFiles = listFilesByExtension(new URL("../../", import.meta.url), ".css");
    const relativePaths = cssFiles.map((file) => file.relativePath);
    expect(relativePaths).toContain("shared/shell/board-shell.css");
    expect(relativePaths).toContain("shared/shell/narrow-mobile.css");

    let totalBaseDvhCount = 0;
    const allViolations: string[] = [];
    for (const file of cssFiles) {
      const parsed = parseCss(readTextFile(file.url));
      const audit = auditStandaloneDvhOverrides(file.relativePath, parsed.declarations);
      totalBaseDvhCount += audit.baseDvhCount;
      allViolations.push(...audit.violations);
    }
    expect(totalBaseDvhCount).toBeGreaterThanOrEqual(7);
    expect(allViolations, "every dvh rule under apps/board/src must have a later standalone/fullscreen vh override").toEqual([]);
  });

  it("ensures styles.css cascade under < 768px standalone/fullscreen resolves .board-shell and .board-shell--detail-open to vh without leaking to >= 768px", () => {
    const narrowMobileDecls = parseCss(NARROW_MOBILE_CSS).declarations;
    const mobileShellDvhProps = narrowMobileDecls
      .filter(
        (d) =>
          d.selector === ".board-shell" &&
          d.atRules.includes("@media (max-width: 767px)") &&
          DVH_VALUE_RE.test(d.value),
      )
      .map((d) => d.property)
      .sort((a, b) => a.localeCompare(b));
    expect(mobileShellDvhProps).toEqual(["height", "max-height"]);

    const cascade = loadStylesCascadeDeclarations(STYLES_CSS, new URL("../../styles.css", import.meta.url));
    const importOrder = [...new Set(cascade.map((entry) => entry.filePath))];
    expect(importOrder.indexOf("./shared/shell/board-shell.css")).toBeGreaterThanOrEqual(0);
    expect(importOrder.indexOf("./shared/shell/narrow-mobile.css")).toBeGreaterThan(
      importOrder.indexOf("./shared/shell/board-shell.css"),
    );

    for (const displayMode of ["standalone", "fullscreen"] as const) {
      const mobileCtx = { viewportWidthPx: 390, displayMode };
      for (const selectors of [[".board-shell"], [".board-shell", ".board-shell--detail-open"]] as const) {
        for (const prop of ["height", "max-height"] as const) {
          const resolved = resolveCascadePropertyValue(cascade, mobileCtx, selectors, prop);
          expect(resolved?.value, `${selectors.join("+")} ${prop} in 390px ${displayMode}`).toBe("100vh");
        }
        const resolvedMinHeight = resolveCascadePropertyValue(cascade, mobileCtx, selectors, "min-height");
        expect(resolvedMinHeight?.value ?? "").not.toMatch(DVH_VALUE_RE);
      }
      const desktopCtx = { viewportWidthPx: 1280, displayMode };
      expect(resolveCascadePropertyValue(cascade, desktopCtx, [".board-shell"], "min-height")?.value).toBe("100vh");
      expect(resolveCascadePropertyValue(cascade, desktopCtx, [".board-shell"], "height")).toBeUndefined();
      expect(resolveCascadePropertyValue(cascade, desktopCtx, [".board-shell"], "max-height")).toBeUndefined();
    }
  });
});

describe("#647 mobile empty-state centering and scroll container guard", () => {
  it("makes .board-narrow-home-body a scrollable flex column so BoardEmptyState my-auto centers vertically", () => {
    const declarations = parseCss(SIDEBAR_ROWS_CSS).declarations;
    const findProp = (selector: string, property: string): string | undefined =>
      declarations.find((d) => d.selector === selector && d.atRules.length === 0 && d.property === property)?.value;

    expect(findProp(".board-narrow-home-body", "display")).toBe("flex");
    expect(findProp(".board-narrow-home-body", "flex-direction")).toBe("column");
    expect(findProp(".board-narrow-home-body", "overflow-y")).toBe("auto");
  });
});

describe("#652 mobile locked-shell scroll container guard for DevicesView and PairingPage", () => {
  it("gives .board-detail-stage flex: 1 below 1024px and makes DevicesView and PairingPage root containers scrollable flex children", () => {
    const tabletDeclarations = parseCss(NARROW_TABLET_CSS).declarations.filter((d) =>
      d.atRules.includes("@media (max-width: 1023px)"),
    );
    const stageFlex = tabletDeclarations.find((d) => d.selector === ".board-detail-stage" && d.property === "flex");
    const detailOnlyStage = tabletDeclarations.find((d) => d.selector.includes(".board-shell--detail-open"));
    expect(stageFlex?.value).toBe("1");
    expect(detailOnlyStage).toBeUndefined();

    const devicesViewTsx = readTextFile(new URL("../../pairing/devices/DevicesView.tsx", import.meta.url));
    const devicesMatch = /<section\s+className="([^"]+)"\s+data-testid="devices-view"/u.exec(devicesViewTsx);
    const devicesTokens = new Set((devicesMatch?.[1] ?? "").trim().split(/\s+/u));
    expect(devicesTokens.has("min-h-0")).toBe(true);
    expect(devicesTokens.has("flex-1")).toBe(true);
    expect(devicesTokens.has("overflow-y-auto")).toBe(true);
    expect(devicesTokens.has("overscroll-y-contain")).toBe(true);
    expect(devicesTokens.has("lg:pb-6")).toBe(true);
    expect(devicesMatch?.[1] ?? "").not.toContain("--space-safe-bottom");

    const pairingPageTsx = readTextFile(new URL("../../pairing/exchange/PairingPage.tsx", import.meta.url));
    const pairingMatch = /<div className="([^"]+)">\s*<PairingTopBar/u.exec(pairingPageTsx);
    const pairingTokens = new Set((pairingMatch?.[1] ?? "").trim().split(/\s+/u));
    expect(pairingTokens.has("min-h-0")).toBe(true);
    expect(pairingTokens.has("flex-1")).toBe(true);
    expect(pairingTokens.has("overflow-y-auto")).toBe(true);
    expect(pairingTokens.has("overscroll-y-contain")).toBe(true);
  });
});
