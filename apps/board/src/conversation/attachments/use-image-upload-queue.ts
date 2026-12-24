import type { AgentId, ImageAttachmentId, SendableAgentStatus } from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import {
  classifyApiError, extractInternalErrorDetail, type BoardApiClientBundle, type BoardApiErrorCode, type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import { withComposerError, type ComposerDraftStore } from "../delivery/composer-draft-store.ts";
import { createPendingImageItem, readImageAsDataUrl, validateImageFileForUpload, type ComposerImageItem } from "../composer/image-attachments.ts";

interface UploadImageRequest {
  readonly localId: string; readonly agentId: AgentId; readonly expectedStatus: SendableAgentStatus;
  readonly file: File; readonly isRetry: boolean;
}

interface ImageUploadQueueParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly store: ComposerDraftStore;
  readonly draftKey: string;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function patchImage(
  images: readonly ComposerImageItem[], localId: string, patch: Partial<ComposerImageItem>,
): readonly ComposerImageItem[] {
  return images.map((item) => (item.localId === localId ? { ...item, ...patch } : item));
}

function hasFailedImage(images: readonly ComposerImageItem[]): boolean {
  return images.some((item) => item.status === "error");
}

type UploadResult =
  | { readonly ok: true; readonly imageId: ImageAttachmentId }
  | { readonly ok: false; readonly aborted: true }
  | { readonly ok: false; readonly aborted: false; readonly code: BoardApiErrorCode; readonly detail: InternalErrorDetail | null };

/**
 * Every real failure comes back with its code and is shown on the image and under the composer.
 * `aborted` only means we cancelled it ourselves because the agent left or the owner signed out:
 * the image is already gone from the draft, so there is nothing to report.
 */
async function uploadImageSafe(apiBundle: BoardApiClientBundle, req: UploadImageRequest, signal: AbortSignal): Promise<UploadResult> {
  try {
    const { imageId } = await apiBundle.client.agents.uploadImage(
      { agentId: req.agentId, expectedStatus: req.expectedStatus, file: req.file }, { signal },
    );
    return signal.aborted ? { ok: false, aborted: true } : { ok: true, imageId };
  } catch (err: unknown) {
    if (signal.aborted) return { ok: false, aborted: true };
    return { ok: false, aborted: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) };
  }
}

/** Results go to the store, not the page, so an upload that finishes after switching agents still counts. */
function useImageUploadMutation(params: ImageUploadQueueParams) {
  const { apiBundle, store, draftKey } = params;
  return useMutation({
    mutationFn: async (req: UploadImageRequest): Promise<void> => {
      const signal = store.signalOf(draftKey);
      const previewDataUrl = await readImageAsDataUrl(req.file);
      if (!signal.aborted) {
        store.update(draftKey, (prev) => ({ ...prev, images: patchImage(prev.images, req.localId, { previewDataUrl }) }));
      }
      const res = await uploadImageSafe(apiBundle, req, signal);
      if (res.ok) {
        store.update(draftKey, (prev) => {
          const next = { ...prev, images: patchImage(prev.images, req.localId, { status: "ready", imageId: res.imageId, errorCode: null }) };
          return req.isRetry && !hasFailedImage(next.images) ? withComposerError(next, null) : next;
        });
      } else if (!res.aborted) {
        if (res.code === "UNAUTHORIZED") params.onUnauthorized();
        else if (res.code === "CONTRACT_VERSION_MISMATCH") params.onVersionMismatch();
        else {
          store.update(draftKey, (prev) => withComposerError(
            { ...prev, images: patchImage(prev.images, req.localId, { status: "error", errorCode: res.code }) }, res.code, res.detail,
          ));
        }
      }
    },
  });
}

function enqueueImageBatch(params: {
  readonly files: readonly File[]; readonly agentId: AgentId; readonly expectedStatus: SendableAgentStatus;
  readonly store: ComposerDraftStore; readonly draftKey: string; readonly mutate: (req: UploadImageRequest) => void;
}): void {
  const { store, draftKey } = params;
  let count = store.read(draftKey).images.length;
  let batchError: BoardApiErrorCode | null = null;
  const added: ComposerImageItem[] = [];
  for (const file of params.files) {
    const validation = validateImageFileForUpload(file, count);
    if (!validation.ok) {
      batchError ??= validation.code;
      continue;
    }
    count += 1;
    added.push(createPendingImageItem(store.nextImageLocalId(), file, validation.mimeType));
  }
  if (batchError === null && added.length === 0) return;
  store.update(draftKey, (prev) =>
    withComposerError({ ...prev, images: [...prev.images, ...added], droppedImageCount: 0 }, batchError),
  );
  for (const { localId, file } of added) {
    params.mutate({ localId, agentId: params.agentId, expectedStatus: params.expectedStatus, file, isRetry: false });
  }
}

export interface ImageUploadQueue {
  readonly images: readonly ComposerImageItem[];
  readonly enqueueFiles: (files: readonly File[], agentId: AgentId, expectedStatus: SendableAgentStatus) => void;
  readonly retryImage: (localId: string, agentId: AgentId, expectedStatus: SendableAgentStatus) => void;
  readonly retryAllFailed: (agentId: AgentId, expectedStatus: SendableAgentStatus) => void;
  readonly removeImage: (localId: string) => void;
  readonly clearImages: () => void;
}

export function useImageUploadQueue(params: ImageUploadQueueParams): ImageUploadQueue {
  const { store, draftKey } = params;
  const { images } = store.read(draftKey);
  const uploadMutation = useImageUploadMutation(params);

  const retryItems = (
    targets: readonly ComposerImageItem[], agentId: AgentId, expectedStatus: SendableAgentStatus,
  ): void => {
    for (const { localId, file } of targets) {
      store.update(draftKey, (prev) => ({ ...prev, images: patchImage(prev.images, localId, { status: "uploading", errorCode: null }) }));
      uploadMutation.mutate({ localId, agentId, expectedStatus, file, isRetry: true });
    }
  };

  return {
    images,
    enqueueFiles: (files, agentId, expectedStatus) => {
      enqueueImageBatch({ files, agentId, expectedStatus, store, draftKey, mutate: uploadMutation.mutate });
    },
    retryImage: (localId, agentId, expectedStatus) => {
      retryItems(images.filter((item) => item.localId === localId && item.status === "error"), agentId, expectedStatus);
    },
    retryAllFailed: (agentId, expectedStatus) => {
      retryItems(images.filter((item) => item.status === "error"), agentId, expectedStatus);
    },
    removeImage: (localId) => {
      store.update(draftKey, (prev) => {
        const nextImages = prev.images.filter((item) => item.localId !== localId);
        const next = { ...prev, images: nextImages, ...(nextImages.length === 0 ? { droppedImageCount: 0 } : {}) };
        return hasFailedImage(prev.images) && !hasFailedImage(next.images) ? withComposerError(next, null) : next;
      });
    },
    clearImages: () => { store.update(draftKey, (prev) => ({ ...prev, images: [], droppedImageCount: 0 })); },
  };
}
