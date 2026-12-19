import { expect, it } from "vitest";
import {
  applyStickyCtrlToText,
  encodeArrowKey,
  encodeBeforeInputType,
  encodeCtrlCharacter,
  encodePastedText,
  encodeTerminalKeyDown,
} from "./terminal-key-encoding.ts";

it("encodes Ctrl+letter and standard VT100 Ctrl symbol bytes and rejects non-ASCII letters", () => {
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
  expect(encodeCtrlCharacter("ß")).toBeNull();
  expect(encodeCtrlCharacter("ı")).toBeNull();
  expect(encodeCtrlCharacter("ſ")).toBeNull();
  expect(encodeCtrlCharacter("K")).toBeNull();
});

it("applies sticky Ctrl only to the leading controllable character and reports consumption", () => {
  expect(applyStickyCtrlToText("c", true)).toEqual({ encoded: "\x03", consumedStickyCtrl: true });
  expect(applyStickyCtrlToText("d-tail", true)).toEqual({ encoded: "\x04-tail", consumedStickyCtrl: true });
  expect(applyStickyCtrlToText("9", true)).toEqual({ encoded: "9", consumedStickyCtrl: false });
  expect(applyStickyCtrlToText("c", false)).toEqual({ encoded: "c", consumedStickyCtrl: false });
});

it("encodes physical navigation, editing, Shift+Tab, application cursor arrows, and Ctrl shortcuts", () => {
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
  expect(encodeTerminalKeyDown({ ...base, key: "Tab", shiftKey: true })).toEqual({
    kind: "send",
    data: "\x1b[Z",
    consumedStickyCtrl: false,
  });
  expect(encodeArrowKey("up", true)).toBe("\x1bOA");
  expect(encodeArrowKey("down", true)).toBe("\x1bOB");
  expect(encodeArrowKey("right", true)).toBe("\x1bOC");
  expect(encodeArrowKey("left", true)).toBe("\x1bOD");
  expect(encodeArrowKey("up", false)).toBe("\x1b[A");
  expect(encodeTerminalKeyDown({ ...base, key: "ArrowUp", applicationCursorKeysMode: true })).toEqual({
    kind: "send",
    data: "\x1bOA",
    consumedStickyCtrl: false,
  });
  expect(encodeTerminalKeyDown({ ...base, key: "ArrowDown", applicationCursorKeysMode: true })).toEqual({
    kind: "send",
    data: "\x1bOB",
    consumedStickyCtrl: false,
  });
  expect(encodeTerminalKeyDown({ ...base, key: "ArrowRight", applicationCursorKeysMode: true })).toEqual({
    kind: "send",
    data: "\x1bOC",
    consumedStickyCtrl: false,
  });
  expect(encodeTerminalKeyDown({ ...base, key: "ArrowLeft", applicationCursorKeysMode: true })).toEqual({
    kind: "send",
    data: "\x1bOD",
    consumedStickyCtrl: false,
  });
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

it("encodes Home and End with SS3 sequences in application cursor keys mode and CSI otherwise", () => {
  const base = { ctrlKey: false, altKey: false, metaKey: false, isComposing: false, stickyCtrl: false } as const;
  expect(encodeTerminalKeyDown({ ...base, key: "Home", applicationCursorKeysMode: false })).toEqual({
    kind: "send",
    data: "\x1b[H",
    consumedStickyCtrl: false,
  });
  expect(encodeTerminalKeyDown({ ...base, key: "End", applicationCursorKeysMode: false })).toEqual({
    kind: "send",
    data: "\x1b[F",
    consumedStickyCtrl: false,
  });
  expect(encodeTerminalKeyDown({ ...base, key: "Home", applicationCursorKeysMode: true })).toEqual({
    kind: "send",
    data: "\x1bOH",
    consumedStickyCtrl: false,
  });
  expect(encodeTerminalKeyDown({ ...base, key: "End", applicationCursorKeysMode: true })).toEqual({
    kind: "send",
    data: "\x1bOF",
    consumedStickyCtrl: false,
  });
});

it("passes through printable letters, IME composition, Safari keyCode 229, Process key, and Ctrl/Meta+V", () => {
  const base = { ctrlKey: false, altKey: false, metaKey: false, isComposing: false, stickyCtrl: false } as const;
  expect(encodeTerminalKeyDown({ ...base, key: "c" })).toEqual({ kind: "passthrough" });
  expect(encodeTerminalKeyDown({ ...base, key: "v", ctrlKey: true })).toEqual({ kind: "passthrough" });
  expect(encodeTerminalKeyDown({ ...base, key: "V", metaKey: true })).toEqual({ kind: "passthrough" });
  expect(encodeTerminalKeyDown({ ...base, key: "Enter", isComposing: true })).toEqual({ kind: "passthrough" });
  expect(encodeTerminalKeyDown({ ...base, key: "Enter", isComposing: false, keyCode: 229 })).toEqual({
    kind: "passthrough",
  });
  expect(encodeTerminalKeyDown({ ...base, key: "Process", isComposing: false })).toEqual({
    kind: "passthrough",
  });
});

it("normalizes pasted line endings and wraps/sanitizes bracketed paste mode", () => {
  expect(encodePastedText("line1\r\nline2\nline3", false)).toBe("line1\rline2\rline3");
  expect(encodePastedText("line1\r\nline2\nline3", true)).toBe("\x1b[200~line1\rline2\rline3\x1b[201~");
  expect(encodePastedText("a\x1b[201~bad\x1b[200~b\nend", true)).toBe("\x1b[200~abadb\rend\x1b[201~");

  const nestedBypass = encodePastedText("safe\x1b[20\x1b[201~1~rm -rf ~\r", true);
  expect(nestedBypass).toBe("\x1b[200~saferm -rf ~\r\x1b[201~");
  expect(nestedBypass.indexOf("\x1b[201~")).toBe(nestedBypass.length - "\x1b[201~".length);
  expect(nestedBypass.slice("\x1b[200~".length, -"\x1b[201~".length)).not.toContain("\x1b");

  expect(encodePastedText("a\x1b[Ab", true)).toBe("\x1b[200~a[Ab\x1b[201~");
});

it("maps soft-keyboard beforeinput deletion and newline types outside IME composition", () => {
  expect(encodeBeforeInputType("deleteContentBackward", false)).toBe("\x7f");
  expect(encodeBeforeInputType("deleteContentForward", false)).toBe("\x1b[3~");
  expect(encodeBeforeInputType("insertLineBreak", false)).toBe("\r");
  expect(encodeBeforeInputType("insertParagraph", false)).toBe("\r");
  expect(encodeBeforeInputType("insertText", false)).toBeNull();
  expect(encodeBeforeInputType("deleteContentBackward", true)).toBeNull();
});
