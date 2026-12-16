// @vitest-environment happy-dom
import { expect, it } from "vitest";
import {
  computeTerminalGridSize,
  measureTerminalContainerGrid,
} from "./terminal-viewport-size.ts";

it("computes cols and rows across mobile, landscape, and desktop widths without exceeding availableWidth", () => {
  const cellWidthPx = 7.22;
  const cellHeightPx = 16.8;

  const mobile = computeTerminalGridSize({
    availableWidthPx: 342,
    availableHeightPx: 680,
    cellWidthPx,
    cellHeightPx,
  });
  expect(mobile).not.toBeNull();
  expect(mobile?.cols).toBeGreaterThanOrEqual(20);
  expect(mobile?.cols).toBeLessThanOrEqual(65);
  expect((mobile?.cols ?? 0) * cellWidthPx).toBeLessThanOrEqual(342);

  const landscape = computeTerminalGridSize({
    availableWidthPx: 788,
    availableHeightPx: 260,
    cellWidthPx,
    cellHeightPx,
  });
  expect(landscape).not.toBeNull();
  expect(landscape?.cols ?? 0).toBeGreaterThan(mobile?.cols ?? 0);
  expect((landscape?.cols ?? 0) * cellWidthPx).toBeLessThanOrEqual(788);

  const exactSubpixelBoundary = computeTerminalGridSize({
    availableWidthPx: 72.2,
    availableHeightPx: 168,
    cellWidthPx,
    cellHeightPx,
    minCols: 5,
    minRows: 3,
  });
  expect(exactSubpixelBoundary).toEqual({ cols: 9, rows: 9 });
  expect((exactSubpixelBoundary?.cols ?? 0) * cellWidthPx).toBeLessThan(72.2);
});

it("clamps computed dimensions within min/max bounds and returns null for zero, negative, or non-finite inputs", () => {
  expect(
    computeTerminalGridSize({
      availableWidthPx: 40,
      availableHeightPx: 20,
      cellWidthPx: 8,
      cellHeightPx: 16,
    }),
  ).toEqual({ cols: 20, rows: 5 });

  expect(
    computeTerminalGridSize({
      availableWidthPx: 9000,
      availableHeightPx: 5000,
      cellWidthPx: 7,
      cellHeightPx: 15,
    }),
  ).toEqual({ cols: 500, rows: 200 });

  expect(
    computeTerminalGridSize({
      availableWidthPx: 0,
      availableHeightPx: 400,
      cellWidthPx: 7.2,
      cellHeightPx: 16.8,
    }),
  ).toBeNull();
  expect(
    computeTerminalGridSize({
      availableWidthPx: 400,
      availableHeightPx: -10,
      cellWidthPx: 7.2,
      cellHeightPx: 16.8,
    }),
  ).toBeNull();
  expect(
    computeTerminalGridSize({
      availableWidthPx: 400,
      availableHeightPx: 300,
      cellWidthPx: 0,
      cellHeightPx: 16.8,
    }),
  ).toBeNull();
  expect(
    computeTerminalGridSize({
      availableWidthPx: Number.NaN,
      availableHeightPx: 300,
      cellWidthPx: 7.2,
      cellHeightPx: 16.8,
    }),
  ).toBeNull();
});

it("gracefully returns null in zero-layout DOM and measures padding-adjusted grid when layout metrics exist", () => {
  const bodyEl = document.createElement("div");
  const screenEl = document.createElement("div");
  bodyEl.appendChild(screenEl);
  document.body.appendChild(bodyEl);

  try {
    expect(measureTerminalContainerGrid(bodyEl, screenEl)).toBeNull();

    bodyEl.style.paddingLeft = "16px";
    bodyEl.style.paddingRight = "16px";
    bodyEl.style.paddingTop = "12px";
    bodyEl.style.paddingBottom = "12px";
    Object.defineProperty(bodyEl, "clientWidth", { configurable: true, get: () => 374 });
    Object.defineProperty(bodyEl, "clientHeight", { configurable: true, get: () => 700 });

    let seenProbeAttr: string | null = null;
    let seenProbeClass = "";
    let seenProbeFont = "";
    let seenProbeLineHeight = "";
    const originalAppendChild = screenEl.appendChild.bind(screenEl);
    screenEl.appendChild = <T extends Node>(node: T): T => {
      const appended = originalAppendChild(node);
      if (node instanceof HTMLElement) {
        seenProbeAttr = node.getAttribute("data-terminal-measure-probe");
        seenProbeClass = node.className;
        seenProbeFont = node.style.font;
        seenProbeLineHeight = node.style.lineHeight;
        node.getBoundingClientRect = (): DOMRect => new DOMRect(0, 0, 720, 16.8);
      }
      return appended;
    };

    const measured = measureTerminalContainerGrid(bodyEl, screenEl);
    expect(measured).toEqual({ cols: 47, rows: 40 });
    expect(seenProbeAttr).toBe("true");
    expect(seenProbeClass).toBe("");
    expect(seenProbeFont).toBe("inherit");
    expect(seenProbeLineHeight).toBe("inherit");
    expect(screenEl.children).toHaveLength(0);
  } finally {
    bodyEl.remove();
  }
});
