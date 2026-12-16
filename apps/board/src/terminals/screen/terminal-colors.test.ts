import { Terminal } from "@xterm/headless";
import postcss from "postcss";
import { expect, it } from "vitest";
import { readTextFile } from "../../testing/style-checks/board-files-test-fixture.ts";
import { palette256ToHex, resolveCellStyle } from "./terminal-colors.ts";

const TERMINAL_SCREEN_CSS = readTextFile(new URL("./terminal-screen.css", import.meta.url));

function cssRuleDecl(selector: string, prop: string): string | null {
  const root = postcss.parse(TERMINAL_SCREEN_CSS);
  let found: string | null = null;
  root.walkRules((rule) => {
    if (rule.selector.trim() !== selector) return;
    rule.walkDecls(prop, (decl) => { found = decl.value.trim(); });
  });
  return found;
}

function resolveCascadeProp(classNames: readonly string[], prop: string): string | null {
  const classSet = new Set(classNames);
  const root = postcss.parse(TERMINAL_SCREEN_CSS);
  let bestSpec = -1;
  let bestVal: string | null = null;
  root.walkRules((rule) => {
    for (const rawSel of rule.selector.split(",")) {
      const sel = rawSel.trim();
      if (!/^(?:\.[a-zA-Z0-9_-]+)+$/.test(sel)) continue;
      const required = sel.slice(1).split(".");
      if (!required.every((cls) => classSet.has(cls))) continue;
      const spec = required.length;
      rule.walkDecls(prop, (decl) => {
        if (spec >= bestSpec) {
          bestSpec = spec;
          bestVal = decl.value.trim();
        }
      });
    }
  });
  return bestVal;
}

function renderAndReadCell(ansi: string, col = 0) {
  const term = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
  return new Promise<ReturnType<typeof resolveCellStyle>>((done) => {
    term.write(ansi, () => {
      const cell = term.buffer.active.getLine(0)?.getCell(col);
      if (cell === undefined) throw new Error("missing cell");
      const resolved = resolveCellStyle(cell);
      term.dispose();
      done(resolved);
    });
  });
}

it("maps 256-color cube and grayscale indices to exact hex values", () => {
  expect(palette256ToHex(196)).toBe("#ff0000");
  expect(palette256ToHex(21)).toBe("#0000ff");
  expect(palette256ToHex(46)).toBe("#00ff00");
  expect(palette256ToHex(173)).toBe("#d7875f");
  expect(palette256ToHex(244)).toBe("#808080");
  expect(palette256ToHex(232)).toBe("#080808");
  expect(palette256ToHex(255)).toBe("#eeeeee");
});

it("maps 16 ANSI colors to token CSS classes and preserves truecolor hex values", async () => {
  const ansi16 = await renderAndReadCell("\u001b[31;44mA\u001b[0m");
  expect(ansi16.className).toBe("terminal-fg-1 terminal-bg-4");
  expect(ansi16.fgHex).toBeNull();
  expect(ansi16.bgHex).toBeNull();

  const rgb = await renderAndReadCell("\u001b[1;3;38;2;255;140;0;48;2;90;170;255mB\u001b[0m");
  expect(rgb.className).toBe("terminal-bold terminal-italic");
  expect(rgb.fgHex).toBe("#ff8c00");
  expect(rgb.bgHex).toBe("#5aaaff");
});

it("swaps foreground and background cleanly under inverse video", async () => {
  const invDefault = await renderAndReadCell("\u001b[7m \u001b[0m");
  expect(invDefault.className).toBe("terminal-fg-inv-default terminal-bg-inv-default");
  expect(invDefault.hasVisibleStyle).toBe(true);

  const invAnsi = await renderAndReadCell("\u001b[7;31m \u001b[0m");
  expect(invAnsi.className).toBe("terminal-fg-inv-default terminal-bg-1");

  const invRgb = await renderAndReadCell("\u001b[7;38;2;0;200;0m \u001b[0m");
  expect(invRgb.className).toBe("terminal-fg-inv-default");
  expect(invRgb.bgHex).toBe("#00c800");
});

it("hides only foreground text for invisible cells and dims only foreground for dim cells", async () => {
  const invisible = await renderAndReadCell("\u001b[8;38;2;255;0;0;48;2;0;255;0mS\u001b[0m");
  expect(invisible.className).toBe("terminal-invisible");
  expect(invisible.fgHex).toBeNull();
  expect(invisible.bgHex).toBe("#00ff00");

  const dimRgb = await renderAndReadCell("\u001b[2;38;2;255;140;0;48;2;0;200;0mD\u001b[0m");
  expect(dimRgb.className).toBe("terminal-dim");
  expect(dimRgb.fgHex).toBe("#ff8c0080");
  expect(dimRgb.bgHex).toBe("#00c800");

  expect(cssRuleDecl(".terminal-invisible", "opacity")).toBeNull();
  expect(cssRuleDecl(".terminal-invisible", "color")).toBe("transparent");
  expect(cssRuleDecl(".terminal-dim", "opacity")).toBeNull();
  expect(cssRuleDecl(".terminal-dim", "color")).toBe("color-mix(in srgb, var(--color-terminal-fg) 50%, transparent)");
  expect(cssRuleDecl(".terminal-dim.terminal-fg-1", "color")).toBe("color-mix(in srgb, var(--color-terminal-ansi-1) 50%, transparent)");

  const dimAndInvisible = await renderAndReadCell("\u001b[2;8;31;42mH\u001b[0m");
  expect(dimAndInvisible.fgHex).toBeNull();
  expect(dimAndInvisible.className.split(" ")).toContain("terminal-invisible");
  expect(dimAndInvisible.className.split(" ")).toContain("terminal-bg-2");
  expect(resolveCascadeProp(dimAndInvisible.className.split(" "), "color")).toBe("transparent");
  expect(resolveCascadeProp(["terminal-dim", "terminal-invisible"], "color")).toBe("transparent");
});

it("renders combined underline, strikethrough, and overline decorations without dropping any line", () => {
  expect(cssRuleDecl(".terminal-underline.terminal-strikethrough", "text-decoration-line")).toBe("underline line-through");
  expect(cssRuleDecl(".terminal-underline.terminal-overline", "text-decoration-line")).toBe("underline overline");
  expect(cssRuleDecl(".terminal-strikethrough.terminal-overline", "text-decoration-line")).toBe("line-through overline");
  expect(cssRuleDecl(".terminal-underline.terminal-strikethrough.terminal-overline", "text-decoration-line")).toBe("underline line-through overline");
  expect(cssRuleDecl(".terminal-wide-cell", "width")).toBe("2ch");
  expect(cssRuleDecl(".terminal-wide-cell", "overflow")).toBeNull();
  expect(cssRuleDecl(".terminal-single-cell", "width")).toBe("1ch");
  expect(cssRuleDecl(".terminal-single-cell", "overflow")).toBeNull();
});
