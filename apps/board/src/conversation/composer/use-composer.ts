import { isAgentStatusSendable, type AgentId, type AgentSummary, type OutboundMessageId, type SendAgentMessageOutput, type SendableAgentStatus } from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import {
  generateOutboundMessageId,
  isRetryableSendError,
  type PendingRetryMessageInput,
} from "../session/outbound-send-retry.ts";
import {
  createPendingImageItem,
  readImageAsDataUrl,
  validateImageFileForUpload,
  type ComposerImageItem,
} from "./image-attachments.ts";
import {
  formatQuotedMessage,
  type ComposerQuote,
} from "./composer-quote-format.ts";

export interface ComposerDraft {
  readonly text: string;
  readonly setText: (next: string) => void;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
  readonly setError: (code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null) => void;
  readonly submitting: boolean;
  readonly setSubmitting: (next: boolean) => void;
  readonly uploadQueue: ReturnType<typeof useImageUploadQueue>;
  readonly setAskHasDraft: (hasDraft: boolean) => void;
}

export interface UseComposerControllerParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly isLocked: boolean;
  readonly postDenyUnlock?: boolean;
  readonly quotes: readonly ComposerQuote[];
  readonly draft?: ComposerDraft | undefined;
  readonly onQuotesSent: (sentQuotes: readonly ComposerQuote[]) => void;
  readonly onMessageSent: (output: SendAgentMessageOutput, sentText: string) => void;
  readonly onTransientSendFailure?: ((entry: PendingRetryMessageInput) => void) | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export interface ComposerController {
  readonly text: string;
  readonly setText: (next: string) => void;
  readonly images: readonly ComposerImageItem[];
  readonly hasFailedImage: boolean;
  readonly sending: boolean;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
  readonly canSubmit: boolean;
  readonly addFiles: (files: readonly File[]) => void;
  readonly retryImage: (localId: string) => void;
  readonly retryFailedImages: () => void;
  readonly removeImage: (localId: string) => void;
  readonly send: () => void;
}

interface UploadImageRequest {
  readonly localId: string; readonly agentId: AgentId; readonly expectedStatus: SendableAgentStatus;
  readonly file: File; readonly isRetry: boolean;
}

function useImageUploadMutation(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly setImages: React.Dispatch<React.SetStateAction<readonly ComposerImageItem[]>>;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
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
  readonly mutate: (req: UploadImageRequest) => void;
  readonly onError: (code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null) => void;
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

function useImageUploadQueue(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onError: (code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null) => void;
}) {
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

function clearSubmittedDraft(
  draft: ComposerDraft,
  sentQuotes: readonly ComposerQuote[],
  onQuotesSent: (sentQuotes: readonly ComposerQuote[]) => void,
): void {
  draft.setText("");
  draft.uploadQueue.clearImages();
  draft.setError(null);
  if (sentQuotes.length > 0) onQuotesSent(sentQuotes);
}

function useSendMessageMutation(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly draft: ComposerDraft;
  readonly onQuotesSent: (sentQuotes: readonly ComposerQuote[]) => void;
  readonly onMessageSent: (output: SendAgentMessageOutput, sentText: string) => void;
  readonly onTransientSendFailure?: ((entry: PendingRetryMessageInput) => void) | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}) {
  return useMutation({
    mutationFn: async (input: {
      readonly messageId: OutboundMessageId;
      readonly agentId: AgentId;
      readonly expectedStatus: SendableAgentStatus;
      readonly text: string;
      readonly imageIds: readonly NonNullable<ComposerImageItem["imageId"]>[];
      readonly sentQuotes: readonly ComposerQuote[];
    }) => {
      try {
        const output = await params.apiBundle.client.agents.sendMessage({
          agentId: input.agentId, expectedStatus: input.expectedStatus, text: input.text, messageId: input.messageId,
          ...(input.imageIds.length > 0 ? { imageIds: [...input.imageIds] } : {}),
        });
        clearSubmittedDraft(params.draft, input.sentQuotes, params.onQuotesSent);
        params.onMessageSent(output, input.text);
      } catch (err: unknown) {
        const code = classifyApiError(err);
        if (code === "UNAUTHORIZED") params.onUnauthorized();
        else if (code === "CONTRACT_VERSION_MISMATCH") params.onVersionMismatch();
        else if (isRetryableSendError(code) && params.onTransientSendFailure !== undefined) {
          clearSubmittedDraft(params.draft, input.sentQuotes, params.onQuotesSent);
          params.onTransientSendFailure({
            messageId: input.messageId, agentId: input.agentId, expectedStatus: input.expectedStatus,
            text: input.text, imageIds: input.imageIds,
          });
        } else params.draft.setError(code, extractInternalErrorDetail(err));
      } finally {
        params.draft.setSubmitting(false);
      }
    },
  });
}

function resolveSendableStatus(
  agent: AgentSummary | null, isLocked: boolean, postDenyUnlock: boolean,
): SendableAgentStatus | null {
  if (isLocked || agent === null) return null;
  if (isAgentStatusSendable(agent.status)) return agent.status;
  if (postDenyUnlock && agent.status === "waiting" && agent.waitingKind === "approval") return "working";
  return null;
}

function deriveSubmitState(params: {
  readonly agent: AgentSummary | null;
  readonly isLocked: boolean;
  readonly postDenyUnlock: boolean;
  readonly images: readonly ComposerImageItem[];
  readonly text: string;
  readonly quotes: readonly ComposerQuote[];
  readonly isSending: boolean;
}) {
  const sendableStatus = resolveSendableStatus(params.agent, params.isLocked, params.postDenyUnlock);
  const hasUploading = params.images.some((item) => item.status === "uploading");
  const hasFailedImage = params.images.some((item) => item.status === "error");
  const readyImageIds = params.images
    .map((item) => item.imageId)
    .filter((id): id is NonNullable<typeof id> => id !== null);
  const hasPayload = params.text.trim().length > 0 || readyImageIds.length > 0 || params.quotes.length > 0;
  const canSubmit = sendableStatus !== null && !params.isSending && !hasUploading && !hasFailedImage && hasPayload;
  return { sendableStatus, hasFailedImage, readyImageIds, canSubmit };
}

export function useComposerDraft(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onComposerDraftChange?: ((hasDraft: boolean) => void) | undefined;
}): ComposerDraft {
  const { apiBundle, onUnauthorized, onVersionMismatch, onComposerDraftChange } = params;
  const [text, setText] = useState<string>("");
  const [errorState, setErrorState] = useState<{ readonly code: BoardApiErrorCode | null; readonly detail: InternalErrorDetail | null }>({ code: null, detail: null });
  const setError = (code: BoardApiErrorCode | null, detail: InternalErrorDetail | null = null): void => {
    setErrorState({ code, detail: code === "INTERNAL_ERROR" ? detail : null });
  };
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [askHasDraft, setAskHasDraft] = useState<boolean>(false);
  const uploadQueue = useImageUploadQueue({ apiBundle, onUnauthorized, onVersionMismatch, onError: setError });
  const hasAnyDraft = text.trim().length > 0 || uploadQueue.images.length > 0 || askHasDraft;
  useEffect(() => { onComposerDraftChange?.(hasAnyDraft); }, [hasAnyDraft, onComposerDraftChange]);
  useEffect(() => () => { onComposerDraftChange?.(false); }, [onComposerDraftChange]);
  return { text, setText, errorCode: errorState.code, errorDetail: errorState.detail, setError, submitting, setSubmitting, uploadQueue, setAskHasDraft };
}

export function useComposerController(params: UseComposerControllerParams): ComposerController {
  const { apiBundle, agent, isLocked, quotes, onQuotesSent, onUnauthorized, onVersionMismatch } = params;
  const internalDraft = useComposerDraft({ apiBundle, onUnauthorized, onVersionMismatch });
  const draft = params.draft ?? internalDraft;
  const { text, setText, errorCode, errorDetail, setError, submitting, setSubmitting, uploadQueue } = draft;
  const sendMutation = useSendMessageMutation({
    apiBundle, draft, onQuotesSent, onMessageSent: params.onMessageSent,
    onTransientSendFailure: params.onTransientSendFailure, onUnauthorized, onVersionMismatch,
  });
  const sending = submitting || sendMutation.isPending;
  const { sendableStatus, hasFailedImage, readyImageIds, canSubmit } = deriveSubmitState({
    agent, isLocked, postDenyUnlock: params.postDenyUnlock === true, images: uploadQueue.images, text, quotes, isSending: sending,
  });

  return {
    text, setText, images: uploadQueue.images, hasFailedImage, sending,
    errorCode, errorDetail, canSubmit, removeImage: uploadQueue.removeImage,
    addFiles: (files) => { if (agent !== null && sendableStatus !== null) uploadQueue.enqueueFiles(files, agent.id, sendableStatus); },
    retryImage: (localId) => { if (agent !== null && sendableStatus !== null && !sending) uploadQueue.retryImage(localId, agent.id, sendableStatus); },
    retryFailedImages: () => { if (agent !== null && sendableStatus !== null && !sending) uploadQueue.retryAllFailed(agent.id, sendableStatus); },
    send: () => {
      if (!canSubmit || agent === null || sendableStatus === null) return;
      const sentQuotes = [...quotes];
      setError(null);
      setSubmitting(true);
      sendMutation.mutate({
        messageId: generateOutboundMessageId(),
        agentId: agent.id, expectedStatus: sendableStatus,
        text: formatQuotedMessage(sentQuotes, text), imageIds: readyImageIds, sentQuotes,
      });
    },
  };
}
