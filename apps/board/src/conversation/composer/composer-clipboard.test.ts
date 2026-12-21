// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import {
  classifyClipboardError,
  insertTextAtSelection,
  readClipboardForComposer,
} from "./composer-clipboard.ts";

const SAMPLE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function setNavigatorClipboard(value: unknown): void {
  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    get: () => value,
  });
}

function fakeItem(
  entries: Readonly<Record<string, Blob | (() => Promise<Blob>)>>,
): ClipboardItem {
  return {
    types: Object.keys(entries),
    presentationStyle: "unspecified",
    getType: (type: string): Promise<Blob> => {
      const entry = entries[type];
      if (entry === undefined) return Promise.reject(new DOMException("Missing type", "NotFoundError"));
      return typeof entry === "function" ? entry() : Promise.resolve(entry);
    },
  };
}

afterEach(() => {
  Reflect.deleteProperty(window.navigator, "clipboard");
});

it("normalizes CRLF and CR line endings to LF from clipboard.read() text/plain items", async () => {
  setNavigatorClipboard({
    read: () =>
      Promise.resolve([
        fakeItem({ "text/plain": new Blob(["line1\r\nline2\rline3\nline4"], { type: "text/plain" }) }),
        fakeItem({ "TEXT/PLAIN": new Blob(["part2\r\nend"], { type: "text/plain" }) }),
      ]),
    readText: vi.fn(),
  });

  const result = await readClipboardForComposer();
  expect(result).toEqual({
    kind: "text",
    text: "line1\nline2\nline3\nline4\npart2\nend",
  });
});

it("normalizes CRLF and CR line endings to LF when falling back to readText()", async () => {
  const readText = vi.fn(() => Promise.resolve("win\r\nmac\runix\n"));
  setNavigatorClipboard({ readText });

  const result = await readClipboardForComposer();
  expect(readText).toHaveBeenCalledTimes(1);
  expect(result).toEqual({ kind: "text", text: "win\nmac\nunix\n" });
});

it("falls back to readText() when clipboard.read throws synchronously or rejects with TypeError", async () => {
  const syncReadText = vi.fn(() => Promise.resolve("sync-fallback\r\nok"));
  setNavigatorClipboard({
    read: () => {
      throw new TypeError("read() unsupported");
    },
    readText: syncReadText,
  });
  expect(await readClipboardForComposer()).toEqual({ kind: "text", text: "sync-fallback\nok" });
  expect(syncReadText).toHaveBeenCalledTimes(1);

  const asyncReadText = vi.fn(() => Promise.resolve("async-fallback\rok"));
  setNavigatorClipboard({
    read: () => Promise.reject(new TypeError("read() rejected")),
    readText: asyncReadText,
  });
  expect(await readClipboardForComposer()).toEqual({ kind: "text", text: "async-fallback\nok" });
  expect(asyncReadText).toHaveBeenCalledTimes(1);
});

it("does not call readText() after NotAllowedError or non-TypeError from clipboard.read()", async () => {
  const deniedReadText = vi.fn(() => Promise.resolve("should-not-run"));
  setNavigatorClipboard({
    read: () => Promise.reject(new DOMException("Permission denied", "NotAllowedError")),
    readText: deniedReadText,
  });
  expect(await readClipboardForComposer()).toEqual({
    kind: "error",
    key: "conversation.composer_paste_denied",
  });
  expect(deniedReadText).not.toHaveBeenCalled();

  const failedReadText = vi.fn(() => Promise.resolve("should-not-run"));
  setNavigatorClipboard({
    read: () => Promise.reject(new Error("transient io error")),
    readText: failedReadText,
  });
  expect(await readClipboardForComposer()).toEqual({
    kind: "error",
    key: "conversation.composer_paste_failed",
  });
  expect(failedReadText).not.toHaveBeenCalled();
});

it("returns classified error when item.getType() fails instead of rejecting", async () => {
  const readText = vi.fn(() => Promise.resolve("unused"));
  setNavigatorClipboard({
    read: () =>
      Promise.resolve([
        fakeItem({
          "image/png": () => Promise.reject(new DOMException("Denied during getType", "NotAllowedError")),
        }),
      ]),
    readText,
  });
  expect(await readClipboardForComposer()).toEqual({
    kind: "error",
    key: "conversation.composer_paste_denied",
  });
  expect(readText).not.toHaveBeenCalled();

  setNavigatorClipboard({
    read: () =>
      Promise.resolve([
        fakeItem({
          "text/plain": () => Promise.reject(new Error("blob read error")),
        }),
      ]),
    readText,
  });
  expect(await readClipboardForComposer()).toEqual({
    kind: "error",
    key: "conversation.composer_paste_failed",
  });
});

it("extracts supported image files ahead of text and handles missing/empty clipboard", async () => {
  setNavigatorClipboard(undefined);
  expect(await readClipboardForComposer()).toEqual({
    kind: "error",
    key: "conversation.composer_paste_unavailable",
  });

  setNavigatorClipboard({
    read: () => Promise.resolve([fakeItem({ "text/html": new Blob(["<b>hi</b>"], { type: "text/html" }) })]),
  });
  expect(await readClipboardForComposer()).toEqual({
    kind: "error",
    key: "conversation.composer_paste_empty",
  });

  setNavigatorClipboard({
    read: () =>
      Promise.resolve([
        fakeItem({
          "image/webp": new Blob([SAMPLE_PNG], { type: "" }),
          "text/plain": new Blob(["ignored when image present"], { type: "text/plain" }),
        }),
      ]),
  });
  const imageResult = await readClipboardForComposer();
  expect(imageResult.kind).toBe("images");
  if (imageResult.kind !== "images") throw new Error(`Expected images result, got ${imageResult.kind}`);
  expect(imageResult.files).toHaveLength(1);
  expect(imageResult.files[0]?.name).toBe("clipboard-1.webp");
  expect(imageResult.files[0]?.type).toBe("image/webp");
});

it("classifies clipboard errors and clamps selection ranges in insertTextAtSelection", () => {
  expect(classifyClipboardError(new DOMException("denied", "NotAllowedError"))).toBe(
    "conversation.composer_paste_denied",
  );
  expect(classifyClipboardError(new TypeError("no api"))).toBe(
    "conversation.composer_paste_unavailable",
  );
  expect(classifyClipboardError(new Error("boom"))).toBe(
    "conversation.composer_paste_failed",
  );

  expect(insertTextAtSelection("hello", 2, 2, "!")).toEqual({ text: "he!llo", cursor: 3 });
  expect(insertTextAtSelection("hello", 4, 1, "-")).toEqual({ text: "h-o", cursor: 2 });
  expect(insertTextAtSelection("hi", -5, 99, "X")).toEqual({ text: "X", cursor: 1 });
});
