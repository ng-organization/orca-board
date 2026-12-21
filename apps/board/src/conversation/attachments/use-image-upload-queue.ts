import type { AgentId, SendableAgentStatus } from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import { createPendingImageItem, readImageAsDataUrl, validateImageFileForUpload, type ComposerImageItem } from "../composer/image-attachments.ts";

interface UploadImageRequest {
  readonly localId: string; readonly agentId: AgentId; readonly expectedStatus: SendableAgentStatus;
  readonly file: File; readonly isRetry: boolean;
}

function useImageUploadMutation(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly setImages: React.Dispatch<React.SetStateAction<readonly ComposerImageItem[]>>;
  readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
  readonly onError: (code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null) => void;
}) {
  return useMutation({
    mutationFn: async (req: UploadImageRequest) => {
      const previewDataUrl = await readImageAsDataUrl(req.file);
      params.setImages((prev) => prev.map((item) => (item.localId === req.localId ? { ...item, previewDataUrl } : item)));
      const uploaded = await params.apiBundle.client.agents.uploadImage({
        agentId: req.agentId, expectedStatus: req.expectedStatus, file: req.file,
      });
      return { localId: req.localId, imageId: uploaded.imageId, isRetry: req.isRetry };
    },
    onSuccess: ({ localId, imageId, isRetry }) => {
      params.setImages((prev) => {
        const next = prev.map((item) =>
          item.localId === localId ? { ...item, status: "ready" as const, imageId, errorCode: null } : item,
        );
        if (isRetry && !next.some((item) => item.status === "error")) params.onError(null);
        return next;
      });
    },
    onError: (err: unknown, req) => {
      const code = classifyApiError(err);
      if (code === "UNAUTHORIZED") params.onUnauthorized();
      else if (code === "CONTRACT_VERSION_MISMATCH") params.onVersionMismatch();
      else {
        params.onError(code, extractInternalErrorDetail(err));
        params.setImages((prev) =>
          prev.map((item) => (item.localId === req.localId ? { ...item, status: "error", errorCode: code } : item)),
        );
      }
    },
  });
}

function enqueueImageBatch(params: {
  readonly files: readonly File[]; readonly existingCount: number; readonly agentId: AgentId;
  readonly expectedStatus: SendableAgentStatus; readonly nextSeqRef: React.RefObject<number>;
  readonly setImages: React.Dispatch<React.SetStateAction<readonly ComposerImageItem[]>>;
  readonly mutate: (req: UploadImageRequest) => void; readonly onError: (code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null) => void;
}): void {
  let count = params.existingCount;
  let batchError: BoardApiErrorCode | null = null;
  let enqueuedAny = false;
  for (const file of params.files) {
    const validation = validateImageFileForUpload(file, count);
    if (!validation.ok) {
      if (batchError === null) batchError = validation.code;
      continue;
    }
    count += 1;
    enqueuedAny = true;
    const localId = `img-${String(params.nextSeqRef.current)}`;
    params.nextSeqRef.current += 1;
    params.setImages((prev) => [...prev, createPendingImageItem(localId, file, validation.mimeType)]);
    params.mutate({ localId, agentId: params.agentId, expectedStatus: params.expectedStatus, file, isRetry: false });
  }
  if (batchError !== null) params.onError(batchError);
  else if (enqueuedAny) params.onError(null);
}

export interface ImageUploadQueue {
  readonly images: readonly ComposerImageItem[];
  readonly enqueueFiles: (files: readonly File[], agentId: AgentId, expectedStatus: SendableAgentStatus) => void;
  readonly retryImage: (localId: string, agentId: AgentId, expectedStatus: SendableAgentStatus) => void;
  readonly retryAllFailed: (agentId: AgentId, expectedStatus: SendableAgentStatus) => void;
  readonly removeImage: (localId: string) => void;
  readonly clearImages: () => void;
}

export function useImageUploadQueue(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onError: (code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null) => void;
}): ImageUploadQueue {
  const [images, setImages] = useState<readonly ComposerImageItem[]>([]);
  const nextImageSeqRef = useRef<number>(1);
  const uploadMutation = useImageUploadMutation({ ...params, setImages });

  const retryItems = (
    targets: readonly ComposerImageItem[], agentId: AgentId, expectedStatus: SendableAgentStatus,
  ): void => {
    if (targets.length === 0) return;
    const retryIds = new Set(targets.map((item) => item.localId));
    setImages((prev) => prev.map((item) => (retryIds.has(item.localId) ? { ...item, status: "uploading", errorCode: null } : item)));
    for (const item of targets) {
      uploadMutation.mutate({ localId: item.localId, agentId, expectedStatus, file: item.file, isRetry: true });
    }
  };

  return {
    images,
    enqueueFiles: (files: readonly File[], agentId: AgentId, expectedStatus: SendableAgentStatus) => {
      enqueueImageBatch({
        files, existingCount: images.length, agentId, expectedStatus,
        nextSeqRef: nextImageSeqRef, setImages, mutate: uploadMutation.mutate, onError: params.onError,
      });
    },
    retryImage: (localId: string, agentId: AgentId, expectedStatus: SendableAgentStatus) => {
      const target = images.find((item) => item.localId === localId && item.status === "error");
      if (target !== undefined) retryItems([target], agentId, expectedStatus);
    },
    retryAllFailed: (agentId: AgentId, expectedStatus: SendableAgentStatus) => {
      retryItems(images.filter((item) => item.status === "error"), agentId, expectedStatus);
    },
    removeImage: (localId: string): void => {
      setImages((prev) => {
        const removed = prev.find((item) => item.localId === localId);
        const next = prev.filter((item) => item.localId !== localId);
        if (removed?.status === "error" && !next.some((item) => item.status === "error")) params.onError(null);
        return next;
      });
    },
    clearImages: (): void => { setImages([]); },
  };
}
