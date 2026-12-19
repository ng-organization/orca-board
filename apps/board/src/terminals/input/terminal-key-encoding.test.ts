import { expect, it } from "vitest";
import {
  applyStickyCtrlToText,
  encodeBeforeInputType,
  encodeCtrlCharacter,
  encodeTerminalKeyDown,
} from "./terminal-key-encoding.ts";

it("encodes Ctrl+letter and standard VT100 Ctrl symbol bytes", () => {
  expect(encodeCtrlCharacter("a")).toBe("\x01");
  expect(encodeCtrlCharacter("c")).toBe("\x03");
  expect(encodeCtrlCharacter("C")).toBe("\x03");
  expect(encodeCtrlCharacter("z")).toBe("\x1a");
  expect(encodeCtrlCharacter("[")).toBe("\x1b");
  expect(encodeCtrlCharacter("\\")).toBe("\x1c");
  expect(encodeCtrlCharacter("]")).toBe("\x1d");
  expect(encodeCtrlCharacter("^")).toBe("\x1e");
  expect(encodeCtrlCharacter("_")).toBe("\x1f");
  expect(encodeCtrlCharacter("@")).toBe("\x00");
  expect(encodeCtrlCharacter("1")).toBeNull();
  expect(encodeCtrlCharacter("ab")).toBeNull();
});

it("applies sticky Ctrl only to the leading controllable character and reports consumption", () => {
  expect(applyStickyCtrlToText("c", true)).toEqual({ encoded: "\x03", consumedStickyCtrl: true });
  expect(applyStickyCtrlToText("d-tail", true)).toEqual({ encoded: "\x04-tail", consumedStickyCtrl: true });
  expect(applyStickyCtrlToText("9", true)).toEqual({ encoded: "9", consumedStickyCtrl: false });
  expect(applyStickyCtrlToText("c", false)).toEqual({ encoded: "c", consumedStickyCtrl: false });
});

it("encodes physical navigation, editing, and Ctrl shortcuts into VT100 sequences", () => {
  const base = { ctrlKey: false, altKey: false, metaKey: false, isComposing: false, stickyCtrl: false } as const;
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["Enter", "\r"],
    ["Backspace", "\x7f"],
    ["Tab", "\t"],
    ["Escape", "\x1b"],
    ["ArrowUp", "\x1b[A"],
    ["ArrowDown", "\x1b[B"],
    ["ArrowRight", "\x1b[C"],
    ["ArrowLeft", "\x1b[D"],
  ];
  for (const [key, expected] of cases) {
    expect(encodeTerminalKeyDown({ ...base, key })).toEqual({
      kind: "send",
      data: expected,
      consumedStickyCtrl: false,
    });
  }
  expect(encodeTerminalKeyDown({ ...base, key: "c", ctrlKey: true })).toEqual({
    kind: "send",
    data: "\x03",
    consumedStickyCtrl: false,
  });
  expect(encodeTerminalKeyDown({ ...base, key: "c", stickyCtrl: true })).toEqual({
    kind: "send",
    data: "\x03",
    consumedStickyCtrl: true,
  });
});

it("passes through printable letters, IME composition, and Ctrl/Meta+V native paste shortcuts", () => {
  const base = { ctrlKey: false, altKey: false, metaKey: false, isComposing: false, stickyCtrl: false } as const;
  expect(encodeTerminalKeyDown({ ...base, key: "c" })).toEqual({ kind: "passthrough" });
  expect(encodeTerminalKeyDown({ ...base, key: "v", ctrlKey: true })).toEqual({ kind: "passthrough" });
  expect(encodeTerminalKeyDown({ ...base, key: "V", metaKey: true })).toEqual({ kind: "passthrough" });
  expect(encodeTerminalKeyDown({ ...base, key: "Enter", isComposing: true })).toEqual({ kind: "passthrough" });
});

it("maps soft-keyboard beforeinput deletion and newline types outside IME composition", () => {
  expect(encodeBeforeInputType("deleteContentBackward", false)).toBe("\x7f");
  expect(encodeBeforeInputType("deleteContentForward", false)).toBe("\x1b[3~");
  expect(encodeBeforeInputType("insertLineBreak", false)).toBe("\r");
  expect(encodeBeforeInputType("insertParagraph", false)).toBe("\r");
  expect(encodeBeforeInputType("insertText", false)).toBeNull();
  expect(encodeBeforeInputType("deleteContentBackward", true)).toBeNull();
});
