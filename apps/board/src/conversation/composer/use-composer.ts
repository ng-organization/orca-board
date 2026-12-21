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
} from "../delivery/outbound-send-retry.ts";
import { formatQuotedMessage, type ComposerQuote } from "./composer-quote-format.ts";
import type { ComposerImageItem } from "./image-attachments.ts";
import { useImageUploadQueue } from "../attachments/use-image-upload-queue.ts";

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

interface SendMessageLifecycle {
  readonly beginAttempt: () => AbortController;
  readonly endAttempt: (controller: AbortController) => void;
  readonly isStale: (agentId: AgentId, signal: AbortSignal) => boolean;
  readonly canSettle: (agentId: AgentId) => boolean;
}

type FirstSendResult =
  | { readonly ok: true; readonly output: SendAgentMessageOutput }
  | { readonly ok: false; readonly stale: true }
  | { readonly ok: false; readonly stale: false; readonly code: BoardApiErrorCode; readonly detail: InternalErrorDetail | null };

async function sendFirstAttemptSafe(
  apiBundle: BoardApiClientBundle,
  input: {
    readonly messageId: OutboundMessageId; readonly agentId: AgentId; readonly expectedStatus: SendableAgentStatus;
    readonly text: string; readonly imageIds: readonly NonNullable<ComposerImageItem["imageId"]>[];
  },
  signal: AbortSignal,
  isStale: () => boolean,
): Promise<FirstSendResult> {
  try {
    const output = await apiBundle.client.agents.sendMessage(
      {
        agentId: input.agentId, expectedStatus: input.expectedStatus, text: input.text, messageId: input.messageId,
        ...(input.imageIds.length > 0 ? { imageIds: [...input.imageIds] } : {}),
      },
      { signal },
    );
    return isStale() ? { ok: false, stale: true } : { ok: true, output };
  } catch (err: unknown) {
    if (isStale()) return { ok: false, stale: true };
    return { ok: false, stale: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) };
  }
}

function useSendMessageMutation(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly draft: ComposerDraft;
  readonly lifecycle: SendMessageLifecycle;
  readonly onQuotesSent: (sentQuotes: readonly ComposerQuote[]) => void;
  readonly onMessageSent: (output: SendAgentMessageOutput, sentText: string) => void;
  readonly onTransientSendFailure?: ((entry: PendingRetryMessageInput) => void) | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}) {
  return useMutation({
    mutationFn: async (input: {
      readonly messageId: OutboundMessageId; readonly agentId: AgentId; readonly expectedStatus: SendableAgentStatus;
      readonly text: string; readonly imageIds: readonly NonNullable<ComposerImageItem["imageId"]>[];
      readonly sentQuotes: readonly ComposerQuote[];
    }) => {
      const controller = params.lifecycle.beginAttempt();
      try {
        const res = await sendFirstAttemptSafe(
          params.apiBundle, input, controller.signal,
          () => params.lifecycle.isStale(input.agentId, controller.signal),
        );
        if (res.ok) {
          clearSubmittedDraft(params.draft, input.sentQuotes, params.onQuotesSent);
          params.onMessageSent(res.output, input.text);
        } else if (!res.stale) {
          if (res.code === "UNAUTHORIZED") params.onUnauthorized();
          else if (res.code === "CONTRACT_VERSION_MISMATCH") params.onVersionMismatch();
          else if (isRetryableSendError(res.code) && params.onTransientSendFailure !== undefined) {
            clearSubmittedDraft(params.draft, input.sentQuotes, params.onQuotesSent);
            params.onTransientSendFailure({
              messageId: input.messageId, agentId: input.agentId, expectedStatus: input.expectedStatus,
              text: input.text, imageIds: input.imageIds,
            });
          } else params.draft.setError(res.code, res.detail);
        }
      } finally {
        params.lifecycle.endAttempt(controller);
        if (params.lifecycle.canSettle(input.agentId)) params.draft.setSubmitting(false);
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
  const activeAgentId = agent?.id ?? null;
  const activeAgentIdRef = useRef<AgentId | null>(activeAgentId);
  const inFlightAbortRef = useRef<AbortController | null>(null);
  const unmountedRef = useRef<boolean>(false);
  useEffect(() => {
    unmountedRef.current = false;
    activeAgentIdRef.current = activeAgentId;
    return () => { inFlightAbortRef.current?.abort(); inFlightAbortRef.current = null; };
  }, [activeAgentId]);
  useEffect(() => () => { unmountedRef.current = true; inFlightAbortRef.current?.abort(); inFlightAbortRef.current = null; }, []);
  const lifecycle: SendMessageLifecycle = {
    beginAttempt: () => {
      const c = new AbortController();
      inFlightAbortRef.current = c;
      return c;
    },
    endAttempt: (c) => {
      if (inFlightAbortRef.current === c) inFlightAbortRef.current = null;
    },
    isStale: (id, signal) => signal.aborted || unmountedRef.current || activeAgentIdRef.current !== id,
    canSettle: (id) => !unmountedRef.current && activeAgentIdRef.current === id,
  };
  const sendMutation = useSendMessageMutation({
    apiBundle, draft, lifecycle,
    onQuotesSent, onMessageSent: params.onMessageSent,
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
