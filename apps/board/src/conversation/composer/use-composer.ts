import { isAgentStatusSendable, type AgentId, type AgentSummary, type ConversationBlock, type OutboundMessageId, type SendAgentMessageOutput, type SendableAgentStatus } from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import { useImageUploadQueue } from "../attachments/use-image-upload-queue.ts";
import { ComposerDraftStore, withComposerError } from "../delivery/composer-draft-store.ts";
import {
  isRetryableSendError,
  type PendingRetryMessageInput,
} from "../delivery/outbound-send-retry.ts";
import { resolveOutboundSendTicket } from "../delivery/pending-send-dedupe.ts";
import type { HandoffPendingSend } from "../delivery/sw-draft-handoff.ts";
import { listExistingOwnerBlockIds, type MessageContent } from "../session/conversation-store-state.ts";
import { formatQuotedMessage, type ComposerQuote } from "./composer-quote-format.ts";
import type { ComposerImageItem } from "./image-attachments.ts";

export interface ComposerDraft {
  readonly text: string;
  readonly setText: (next: string) => void;
  readonly droppedImageCount: number;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
  readonly setError: (code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null) => void;
  readonly submitting: boolean;
  readonly pendingSend: HandoffPendingSend | null;
  readonly setSubmitting: (next: boolean, pendingSend?: HandoffPendingSend | null) => void;
  readonly uploadQueue: ReturnType<typeof useImageUploadQueue>;
  /** Aborted when the agent leaves or on sign-out, not when the page unmounts: a send outlives the page it started on. */
  readonly getSignal: () => AbortSignal;
}

export interface SendStart {
  readonly sameContentAhead: number;
  /** The server answered that it did not take the message. */
  readonly refused: () => void;
}

/** Any other failure may still have reached the terminal. */
function isSurelyNotDelivered(code: BoardApiErrorCode): boolean {
  return code === "TERMINAL_NOT_READY" || code === "RATE_LIMITED";
}

export interface UseComposerControllerParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly isLocked: boolean;
  readonly postDenyUnlock?: boolean;
  readonly quotes: readonly ComposerQuote[];
  readonly conversationBlocks?: readonly ConversationBlock[] | undefined;
  readonly draft?: ComposerDraft | undefined;
  /** Told the content of each message just before it is sent; see conversation-store-state.ts. */
  readonly onSendStart?: ((content: MessageContent) => SendStart) | undefined;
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
  readonly droppedImageCount: number;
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
  draft.setSubmitting(false, null);
  draft.setText("");
  draft.uploadQueue.clearImages();
  draft.setError(null);
  if (sentQuotes.length > 0) onQuotesSent(sentQuotes);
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
    readonly instanceKey?: string | undefined;
  },
  signal: AbortSignal,
): Promise<FirstSendResult> {
  try {
    const output = await apiBundle.client.agents.sendMessage(
      {
        agentId: input.agentId, expectedStatus: input.expectedStatus, text: input.text, messageId: input.messageId,
        ...(input.instanceKey !== undefined ? { expectedInstanceKey: input.instanceKey } : {}),
        ...(input.imageIds.length > 0 ? { imageIds: [...input.imageIds] } : {}),
      },
      { signal },
    );
    return signal.aborted ? { ok: false, stale: true } : { ok: true, output };
  } catch (err: unknown) {
    if (signal.aborted) return { ok: false, stale: true };
    return { ok: false, stale: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) };
  }
}

interface SendMutationParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly draft: ComposerDraft;
  readonly onQuotesSent: (sentQuotes: readonly ComposerQuote[]) => void;
  readonly onMessageSent: (output: SendAgentMessageOutput, sentText: string) => void;
  readonly onTransientSendFailure?: ((entry: PendingRetryMessageInput) => void) | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface SendMutationInput {
  readonly messageId: OutboundMessageId; readonly agentId: AgentId; readonly expectedStatus: SendableAgentStatus;
  readonly text: string; readonly imageIds: readonly NonNullable<ComposerImageItem["imageId"]>[];
  readonly sentQuotes: readonly ComposerQuote[]; readonly sentAtMs?: number | undefined;
  readonly baselineOwnerBlockIds?: readonly string[] | undefined;
  readonly sameContentAhead: number; readonly refused?: (() => void) | undefined;
  readonly instanceKey?: string | undefined;
}

function handleFirstSendFailure(
  params: SendMutationParams,
  input: SendMutationInput,
  failure: { readonly code: BoardApiErrorCode; readonly detail: InternalErrorDetail | null },
): void {
  const { code, detail } = failure;
  if (isSurelyNotDelivered(code)) input.refused?.();
  if (code === "UNAUTHORIZED") params.onUnauthorized();
  else if (code === "CONTRACT_VERSION_MISMATCH") params.onVersionMismatch();
  else if (isRetryableSendError(code) && params.onTransientSendFailure !== undefined) {
    params.onTransientSendFailure({
      messageId: input.messageId, agentId: input.agentId, expectedStatus: input.expectedStatus,
      text: input.text, imageIds: input.imageIds, sameContentAhead: input.sameContentAhead,
      ...(input.sentAtMs !== undefined ? { sentAtMs: input.sentAtMs } : {}),
      ...(input.baselineOwnerBlockIds !== undefined ? { baselineOwnerBlockIds: input.baselineOwnerBlockIds } : {}),
      ...(input.instanceKey !== undefined ? { instanceKey: input.instanceKey } : {}),
    });
    clearSubmittedDraft(params.draft, input.sentQuotes, params.onQuotesSent);
  } else params.draft.setError(code, detail);
}

function useSendMessageMutation(params: SendMutationParams) {
  return useMutation({
    mutationFn: async (input: SendMutationInput) => {
      const signal = params.draft.getSignal();
      try {
        const res = await sendFirstAttemptSafe(params.apiBundle, input, signal);
        if (res.ok) {
          clearSubmittedDraft(params.draft, input.sentQuotes, params.onQuotesSent);
          params.onMessageSent(res.output, input.text);
        } else if (!res.stale) handleFirstSendFailure(params, input, res);
      } finally {
        if (!signal.aborted) params.draft.setSubmitting(false, null);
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

/** Key of the draft of a composer that is not backed by a shared store. */
const LOCAL_DRAFT_KEY = "local";

export function useComposerDraft(params: {
  readonly apiBundle: BoardApiClientBundle;
  /** Where drafts are kept by agent; without it the draft lives and dies with this composer. */
  readonly store?: ComposerDraftStore | undefined;
  readonly draftKey?: AgentId | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onComposerDraftChange?: ((hasDraft: boolean) => void) | undefined;
}): ComposerDraft {
  const { apiBundle, draftKey = LOCAL_DRAFT_KEY, onUnauthorized, onVersionMismatch, onComposerDraftChange } = params;
  const [localStore] = useState<ComposerDraftStore>(() => new ComposerDraftStore());
  const store = params.store ?? localStore;
  const { text, images, droppedImageCount, errorCode, errorDetail, submitting, pendingSend } = useSyncExternalStore(
    (l) => store.subscribe(l),
    () => store.read(draftKey),
  );
  const uploadQueue = useImageUploadQueue({ apiBundle, store, draftKey, onUnauthorized, onVersionMismatch });
  const hasAnyDraft = text.trim().length > 0 || images.length > 0;
  useEffect(() => { onComposerDraftChange?.(hasAnyDraft); }, [hasAnyDraft, onComposerDraftChange]);
  useEffect(() => () => { onComposerDraftChange?.(false); }, [onComposerDraftChange]);
  return {
    text, droppedImageCount, errorCode, errorDetail, submitting, pendingSend, uploadQueue,
    setText: (next) => {
      store.update(draftKey, (prev) => ({
        ...prev,
        text: next,
        ...(next.length === 0 && prev.text.length > 0 ? { droppedImageCount: 0 } : {}),
      }));
    },
    setError: (code, detail = null) => { store.update(draftKey, (prev) => withComposerError(prev, code, detail)); },
    setSubmitting: (next, nextPendingSend) => {
      store.update(draftKey, (prev) => ({
        ...prev,
        submitting: next,
        ...(nextPendingSend !== undefined ? { pendingSend: nextPendingSend } : {}),
      }));
    },
    getSignal: () => store.signalOf(draftKey),
  };
}

export function useComposerController(params: UseComposerControllerParams): ComposerController {
  const { apiBundle, agent, isLocked, quotes, onQuotesSent, onUnauthorized, onVersionMismatch } = params;
  const internalDraft = useComposerDraft({ apiBundle, onUnauthorized, onVersionMismatch });
  const draft = params.draft ?? internalDraft;
  const { text, setText, droppedImageCount, errorCode, errorDetail, setError, submitting, pendingSend, setSubmitting, uploadQueue } = draft;
  const sendMutation = useSendMessageMutation({
    apiBundle, draft,
    onQuotesSent, onMessageSent: params.onMessageSent,
    onTransientSendFailure: params.onTransientSendFailure, onUnauthorized, onVersionMismatch,
  });
  const sending = submitting || sendMutation.isPending;
  const { sendableStatus, hasFailedImage, readyImageIds, canSubmit } = deriveSubmitState({
    agent, isLocked, postDenyUnlock: params.postDenyUnlock === true, images: uploadQueue.images, text, quotes, isSending: sending,
  });

  return {
    text, setText, images: uploadQueue.images, droppedImageCount, hasFailedImage, sending,
    errorCode, errorDetail, canSubmit, removeImage: uploadQueue.removeImage,
    addFiles: (files) => { if (agent !== null && sendableStatus !== null) uploadQueue.enqueueFiles(files, agent.id, sendableStatus); },
    retryImage: (localId) => { if (agent !== null && sendableStatus !== null && !sending) uploadQueue.retryImage(localId, agent.id, sendableStatus); },
    retryFailedImages: () => { if (agent !== null && sendableStatus !== null && !sending) uploadQueue.retryAllFailed(agent.id, sendableStatus); },
    send: () => {
      if (!canSubmit || agent === null || sendableStatus === null) return;
      const sentQuotes = [...quotes];
      const baselineIds = params.conversationBlocks !== undefined
        ? listExistingOwnerBlockIds(params.conversationBlocks, pendingSend?.messageId)
        : undefined;
      const content = { text: formatQuotedMessage(sentQuotes, text), imageCount: readyImageIds.length };
      const start = params.onSendStart?.(content);
      const ticket = resolveOutboundSendTicket(
        pendingSend,
        { text, quotes: sentQuotes, imageIds: readyImageIds },
        baselineIds,
        start?.sameContentAhead,
      );
      setError(null);
      setSubmitting(true, ticket);
      sendMutation.mutate({
        messageId: ticket.messageId,
        agentId: agent.id, expectedStatus: sendableStatus,
        text: content.text, imageIds: readyImageIds, sentQuotes,
        sameContentAhead: ticket.sameContentAhead ?? 0, refused: start?.refused,
        ...(agent.instanceKey !== undefined ? { instanceKey: agent.instanceKey } : {}),
        ...(ticket.sentAtMs !== undefined ? { sentAtMs: ticket.sentAtMs } : {}),
        ...(ticket.baselineOwnerBlockIds !== undefined ? { baselineOwnerBlockIds: ticket.baselineOwnerBlockIds } : {}),
      });
    },
  };
}
