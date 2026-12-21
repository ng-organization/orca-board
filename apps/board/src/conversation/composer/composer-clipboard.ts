import { ALLOWED_IMAGE_MIME_TYPES } from "@orca-board/contract";

export type ComposerPasteErrorKey =
  | "conversation.composer_paste_denied"
  | "conversation.composer_paste_unavailable"
  | "conversation.composer_paste_empty"
  | "conversation.composer_paste_failed";

export type ComposerClipboardResult =
  | { readonly kind: "images"; readonly files: readonly File[] }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "error"; readonly key: ComposerPasteErrorKey };

const SUPPORTED_IMAGE_TYPES: ReadonlySet<string> = new Set(ALLOWED_IMAGE_MIME_TYPES);

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function isErrorWithName(err: unknown, name: string): boolean {
  return err instanceof Error && err.name === name;
}

export function classifyClipboardError(err: unknown): ComposerPasteErrorKey {
  if (isErrorWithName(err, "NotAllowedError")) return "conversation.composer_paste_denied";
  if (err instanceof TypeError) return "conversation.composer_paste_unavailable";
  return "conversation.composer_paste_failed";
}

function normalizeClipboardText(text: string): string {
  return text.replace(/\r\n?/gu, "\n");
}

function fileFromImageBlob(blob: Blob, mimeType: string, index: number): File {
  const ext = MIME_EXTENSIONS[mimeType] ?? "png";
  const normalizedBlobType = blob.type.trim().toLowerCase();
  const resolvedType = normalizedBlobType.length > 0 ? normalizedBlobType : mimeType;
  return new File([blob], `clipboard-${String(index + 1)}.${ext}`, { type: resolvedType });
}

async function parseClipboardItems(items: readonly ClipboardItem[]): Promise<ComposerClipboardResult> {
  try {
    const imageFiles: File[] = [];
    for (const item of items) {
      const matchedImageType = item.types.find((type) => SUPPORTED_IMAGE_TYPES.has(type.trim().toLowerCase()));
      if (matchedImageType === undefined) continue;
      const blob = await item.getType(matchedImageType);
      imageFiles.push(fileFromImageBlob(blob, matchedImageType.trim().toLowerCase(), imageFiles.length));
    }
    if (imageFiles.length > 0) return { kind: "images", files: imageFiles };

    const textParts: string[] = [];
    for (const item of items) {
      const matchedTextType = item.types.find((type) => type.trim().toLowerCase() === "text/plain");
      if (matchedTextType === undefined) continue;
      const blob = await item.getType(matchedTextType);
      const chunk = normalizeClipboardText(await blob.text());
      if (chunk.length > 0) textParts.push(chunk);
    }
    if (textParts.length > 0) return { kind: "text", text: textParts.join("\n") };
    return { kind: "error", key: "conversation.composer_paste_empty" };
  } catch (err: unknown) {
    return { kind: "error", key: classifyClipboardError(err) };
  }
}

function readTextFallback(clipboard: Clipboard): Promise<ComposerClipboardResult> {
  if (typeof clipboard.readText !== "function") {
    return Promise.resolve({ kind: "error", key: "conversation.composer_paste_unavailable" });
  }
  let textPromise: Promise<string>;
  try {
    textPromise = clipboard.readText();
  } catch (err: unknown) {
    return Promise.resolve({ kind: "error", key: classifyClipboardError(err) });
  }
  return textPromise.then(
    (rawText): ComposerClipboardResult => {
      const text = normalizeClipboardText(rawText);
      return text.length > 0 ? { kind: "text", text } : { kind: "error", key: "conversation.composer_paste_empty" };
    },
    (err: unknown): ComposerClipboardResult => ({ kind: "error", key: classifyClipboardError(err) }),
  );
}

/**
 * Initiates clipboard read synchronously inside the user's click/tap gesture (required by iOS Safari).
 * Falls back to `readText()` only when `read()` is missing or throws `TypeError`; never retries after `NotAllowedError`.
 */
export function readClipboardForComposer(): Promise<ComposerClipboardResult> {
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (clipboard === undefined) {
    return Promise.resolve({ kind: "error", key: "conversation.composer_paste_unavailable" });
  }
  if (typeof clipboard.read !== "function") {
    return readTextFallback(clipboard);
  }
  let readPromise: Promise<ClipboardItems>;
  try {
    readPromise = clipboard.read();
  } catch (err: unknown) {
    if (err instanceof TypeError) return readTextFallback(clipboard);
    return Promise.resolve({ kind: "error", key: classifyClipboardError(err) });
  }
  return readPromise.then(
    (items): Promise<ComposerClipboardResult> => parseClipboardItems(items),
    (err: unknown): Promise<ComposerClipboardResult> => {
      if (err instanceof TypeError) return readTextFallback(clipboard);
      return Promise.resolve({ kind: "error", key: classifyClipboardError(err) });
    },
  );
}

export function insertTextAtSelection(
  currentText: string,
  selectionStart: number,
  selectionEnd: number,
  insertedText: string,
): { readonly text: string; readonly cursor: number } {
  const clampedStart = Math.max(0, Math.min(selectionStart, currentText.length));
  const clampedEnd = Math.max(0, Math.min(selectionEnd, currentText.length));
  const rangeStart = Math.min(clampedStart, clampedEnd);
  const rangeEnd = Math.max(clampedStart, clampedEnd);
  return {
    text: currentText.slice(0, rangeStart) + insertedText + currentText.slice(rangeEnd),
    cursor: rangeStart + insertedText.length,
  };
}
