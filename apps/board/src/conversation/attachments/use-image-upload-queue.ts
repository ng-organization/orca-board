import type { AgentId, SendableAgentStatus } from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import { classifyApiError, extractInternalErrorDetail, type BoardApiClientBundle, type BoardApiErrorCode } from "../../shared/api/api-client.ts";
import { withComposerError, type ComposerDraftStore } from "../composer/composer-draft-store.ts";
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

/** Results go to the store, not the page, so an upload that finishes after switching agents still counts. */
function useImageUploadMutation(params: ImageUploadQueueParams) {
  const { apiBundle, store, draftKey } = params;
  return useMutation({
    mutationFn: async (req: UploadImageRequest): Promise<void> => {
      const { signal } = store;
      try {
        const previewDataUrl = await readImageAsDataUrl(req.file);
        if (signal.aborted) return;
        store.update(draftKey, (prev) => ({ ...prev, images: patchImage(prev.images, req.localId, { previewDataUrl }) }));
        const { imageId } = await apiBundle.client.agents.uploadImage(
          { agentId: req.agentId, expectedStatus: req.expectedStatus, file: req.file }, { signal },
        );
        if (signal.aborted) return;
        store.update(draftKey, (prev) => {
          const next = { ...prev, images: patchImage(prev.images, req.localId, { status: "ready", imageId, errorCode: null }) };
          return req.isRetry && !hasFailedImage(next.images) ? withComposerError(next, null) : next;
        });
      } catch (err: unknown) {
        if (signal.aborted) return;
        const code = classifyApiError(err);
        if (code === "UNAUTHORIZED") params.onUnauthorized();
        else if (code === "CONTRACT_VERSION_MISMATCH") params.onVersionMismatch();
        else {
          store.update(draftKey, (prev) => withComposerError(
            { ...prev, images: patchImage(prev.images, req.localId, { status: "error", errorCode: code }) }, code, extractInternalErrorDetail(err),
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
  store.update(draftKey, (prev) => withComposerError({ ...prev, images: [...prev.images, ...added] }, batchError));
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
        const next = { ...prev, images: prev.images.filter((item) => item.localId !== localId) };
        return hasFailedImage(prev.images) && !hasFailedImage(next.images) ? withComposerError(next, null) : next;
      });
    },
    clearImages: () => { store.update(draftKey, (prev) => ({ ...prev, images: [] })); },
  };
}
