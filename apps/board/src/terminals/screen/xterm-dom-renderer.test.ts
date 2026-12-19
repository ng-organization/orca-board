// @vitest-environment happy-dom
import { waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { createXtermDomRenderer, decodeBase64ToBytes } from "./xterm-dom-renderer.ts";

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary);
}

it("decodes base64 UTF-8 chunks without corrupting multi-byte characters", () => {
  const sample = "你好世界-orca";
  const bytes = decodeBase64ToBytes(toBase64(sample));
  expect(new TextDecoder().decode(bytes)).toBe(sample);
});

it("renders exact viewport rows, applies CSSOM colors without style tags, and follows resize/reset", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const renderer = createXtermDomRenderer(container);
  try {
    renderer.resetAndResize(12, 3);
    expect(container.querySelectorAll("style")).toHaveLength(0);
    expect(container.children).toHaveLength(3);

    renderer.writeBase64(toBase64("\u001b[48;2;255;80;80m  \u001b[0m\u001b[1mHi\u001b[0m\r\nRow2\r\nRow3\r\nRow4"));
    await waitFor(() => {
      expect(container.textContent).toContain("Row4");
    });
    expect(container.textContent).not.toContain("Hi");
    expect(container.children).toHaveLength(3);
    expect(document.querySelectorAll("style")).toHaveLength(0);

    renderer.resetAndResize(20, 2);
    renderer.writeBase64(toBase64("\u001b[38;2;255;140;0mFresh\u001b[0m"));
    await waitFor(() => {
      expect(container.textContent).toContain("Fresh");
    });
    expect(container.children).toHaveLength(2);
    const coloredSpan = container.querySelector("span");
    expect(coloredSpan?.style.color).toBe("#ff8c00");
  } finally {
    renderer.dispose();
    container.remove();
  }
});

it("treats wide CJK and emojis as 2-cell spans and non-ASCII single-width symbols as 1-cell spans aligned with ASCII", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const renderer = createXtermDomRenderer(container);
  try {
    renderer.resetAndResize(20, 4);
    renderer.writeBase64(toBase64("A中B😀C\r\n😀🚀✅❌⚡\u001b[2;11H|\r\n0123456789\u001b[3;11H|\r\n⏺⎿⠋|"));
    await waitFor(() => {
      expect(container.children[3]?.textContent).toBe("⏺⎿⠋|");
    });
    const row0Spans = Array.from(container.children[0]?.querySelectorAll("span") ?? []).map((el) => ({
      text: el.textContent,
      className: el.className,
    }));
    expect(row0Spans).toEqual([
      { text: "A", className: "" },
      { text: "中", className: "terminal-wide-cell" },
      { text: "B", className: "" },
      { text: "😀", className: "terminal-wide-cell" },
      { text: "C", className: "" },
    ]);
    // 5 emojis occupy 10 columns, so CUP to col 11 lands immediately after the 5th emoji with no gap
    expect(container.children[1]?.textContent).toBe("😀🚀✅❌⚡|");
    const row1Spans = Array.from(container.children[1]?.querySelectorAll("span") ?? []).map((el) => ({
      text: el.textContent,
      className: el.className,
    }));
    expect(row1Spans).toEqual([
      { text: "😀", className: "terminal-wide-cell" },
      { text: "🚀", className: "terminal-wide-cell" },
      { text: "✅", className: "terminal-wide-cell" },
      { text: "❌", className: "terminal-wide-cell" },
      { text: "⚡", className: "terminal-wide-cell" },
      { text: "|", className: "" },
    ]);
    const row3Spans = Array.from(container.children[3]?.querySelectorAll("span") ?? []).map((el) => ({
      text: el.textContent,
      className: el.className,
    }));
    expect(row3Spans).toEqual([
      { text: "⏺", className: "terminal-single-cell" },
      { text: "⎿", className: "terminal-single-cell" },
      { text: "⠋", className: "terminal-single-cell" },
      { text: "|", className: "" },
    ]);
  } finally {
    renderer.dispose();
    container.remove();
  }
});

it("orders resize and resetAndResize strictly after already-queued async writes", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const renderer = createXtermDomRenderer(container);
  try {
    renderer.resetAndResize(20, 4);
    renderer.writeBase64(toBase64("0123456789\u001b[1;15HXY"));
    renderer.resize(10, 4);
    await waitFor(() => {
      expect(container.children[0]?.textContent).toBe("0123456789");
      expect(container.children[1]?.textContent).toBe("\u00a0");
    });

    renderer.writeBase64(toBase64("STALE_BEFORE_RESET"));
    renderer.resetAndResize(20, 4);
    renderer.writeBase64(toBase64("FRESH_AFTER_RESET"));
    await waitFor(() => {
      expect(container.children[0]?.textContent).toBe("FRESH_AFTER_RESET");
    });
    expect(container.textContent).not.toContain("STALE_BEFORE_RESET");
  } finally {
    renderer.dispose();
    container.remove();
  }
});

it("lets outer scroll container scroll up to top before intercepting wheel for scrollback history", async () => {
  const outer = document.createElement("div");
  let outerScrollTop = 120;
  Object.defineProperty(outer, "scrollHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(outer, "clientHeight", { configurable: true, get: () => 300 });
  Object.defineProperty(outer, "scrollTop", {
    configurable: true,
    get: () => outerScrollTop,
    set: (v: number) => { outerScrollTop = v; },
  });
  const container = document.createElement("div");
  outer.appendChild(container);
  document.body.appendChild(outer);
  const renderer = createXtermDomRenderer(container);
  try {
    renderer.resetAndResize(20, 3);
    renderer.writeBase64(toBase64("L1\r\nL2\r\nL3\r\nL4\r\nL5\r\nL6"));
    await waitFor(() => {
      expect(container.children[2]?.textContent).toBe("L6");
    });

    const whileNotAtTop = new WheelEvent("wheel", { deltaY: -100, cancelable: true });
    container.dispatchEvent(whileNotAtTop);
    expect(whileNotAtTop.defaultPrevented).toBe(false);
    expect(container.children[0]?.textContent).toBe("L4");

    outerScrollTop = 0;
    const atTop = new WheelEvent("wheel", { deltaY: -100, cancelable: true });
    container.dispatchEvent(atTop);
    expect(atTop.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(container.children[0]?.textContent).toBe("L1");
    });
  } finally {
    renderer.dispose();
    outer.remove();
  }
});

it("exposes bracketedPasteMode and applicationCursorKeysMode via getModes and resets after dispose", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const renderer = createXtermDomRenderer(container);
  try {
    expect(renderer.getModes()).toEqual({
      bracketedPasteMode: false,
      applicationCursorKeysMode: false,
    });

    renderer.writeBase64(toBase64("\x1b[?2004h\x1b[?1h"));
    await waitFor(() => {
      expect(renderer.getModes()).toEqual({
        bracketedPasteMode: true,
        applicationCursorKeysMode: true,
      });
    });

    renderer.writeBase64(toBase64("\x1b[?2004l\x1b[?1l"));
    await waitFor(() => {
      expect(renderer.getModes()).toEqual({
        bracketedPasteMode: false,
        applicationCursorKeysMode: false,
      });
    });
  } finally {
    renderer.dispose();
    container.remove();
  }

  expect(renderer.getModes()).toEqual({
    bracketedPasteMode: false,
    applicationCursorKeysMode: false,
  });
});
