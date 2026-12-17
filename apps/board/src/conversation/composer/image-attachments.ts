import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_UPLOAD_BYTES,
  type AllowedImageMimeType,
  type ImageAttachmentId,
} from "@orca-board/contract";
import type { BoardApiErrorCode } from "../../shared/api/api-client.ts";

export interface ComposerImageItem {
  readonly localId: string;
  readonly file: File;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly previewDataUrl: string | null;
  readonly status: "uploading" | "ready" | "error";
  readonly imageId: ImageAttachmentId | null;
  readonly errorCode: BoardApiErrorCode | null;
}

export function createPendingImageItem(
  localId: string,
  file: File,
  mimeType: string,
): ComposerImageItem {
  return {
    localId,
    file,
    name: file.name.length > 0 ? file.name : `${localId}.png`,
    mimeType,
    sizeBytes: file.size,
    previewDataUrl: null,
    status: "uploading",
    imageId: null,
    errorCode: null,
  };
}

export type ImageValidationResult =
  | { readonly ok: true; readonly mimeType: AllowedImageMimeType }
  | {
      readonly ok: false;
      readonly code: "UNSUPPORTED_IMAGE_TYPE" | "IMAGE_TOO_LARGE" | "INVALID_INPUT";
    };

const ALLOWED_SET: ReadonlySet<string> = new Set(ALLOWED_IMAGE_MIME_TYPES);

function isAllowedImageMime(
  mimeType: string,
): mimeType is AllowedImageMimeType {
  return ALLOWED_SET.has(mimeType);
}

export function validateImageFileForUpload(
  file: File,
  currentCount: number,
): ImageValidationResult {
  if (currentCount >= MAX_IMAGES_PER_MESSAGE) {
    return { ok: false, code: "INVALID_INPUT" };
  }
  const normalizedType = file.type.trim().toLowerCase();
  if (!isAllowedImageMime(normalizedType)) {
    return { ok: false, code: "UNSUPPORTED_IMAGE_TYPE" };
  }
  if (file.size <= 0 || file.size > MAX_IMAGE_UPLOAD_BYTES) {
    return { ok: false, code: "IMAGE_TOO_LARGE" };
  }
  return { ok: true, mimeType: normalizedType };
}

/**
 * Generates a CSP-compatible `data:` URL preview for a selected image file.
 * Uses FileReader rather than `URL.createObjectURL` because the board shell
 * CSP restricts `img-src` to `'self' data:`.
 */
export function readImageAsDataUrl(file: File): Promise<string | null> {
  if (typeof FileReader === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (): void => {
      resolve(typeof reader.result === "string" ? reader.result : null);
    };
    reader.onerror = (): void => {
      resolve(null);
    };
    reader.readAsDataURL(file);
  });
}

export function extractClipboardImageFiles(
  dataTransfer: DataTransfer | null,
): readonly File[] {
  if (dataTransfer === null) {
    return [];
  }
  const files: File[] = [];
  for (const item of Array.from(dataTransfer.items)) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file !== null) {
        files.push(file);
      }
    }
  }
  if (files.length > 0) {
    return files;
  }
  return Array.from(dataTransfer.files).filter((file) =>
    file.type.startsWith("image/"),
  );
}
