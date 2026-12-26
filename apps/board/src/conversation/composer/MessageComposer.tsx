import {
  type AgentSummary,
  type ConversationBlock,
  type PendingQuestion,
  type SendAgentMessageOutput,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { DragEvent, ReactElement } from "react";
import { formatAgentDisplayName, formatBoardApiError } from "../../agents/state/labels.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { PendingRetryMessageInput } from "../delivery/outbound-send-retry.ts";
import type { ComposerQuote } from "./composer-quote-format.ts";
import { ComposerInputBar } from "./ComposerInputBar.tsx";
import { ComposerImageStrip, ComposerLockBanner, getComposerLockInfo } from "./ComposerLockBanner.tsx";
import { ComposerQuoteStrip } from "./ComposerQuoteStrip.tsx";
import {
  ComposerStopConfirmDialog,
  ComposerStopFeedback,
  useStopAgentController,
  type StopAgentController,
} from "./ComposerStopConfirmDialog.tsx";
import { extractClipboardImageFiles } from "./image-attachments.ts";
import { useComposerController, type ComposerController, type ComposerDraft, type UseComposerControllerParams } from "./use-composer.ts";

export interface MessageComposerProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly projectName?: string | null | undefined;
  readonly viewingPreviousSession: boolean;
  readonly isDisconnected?: boolean | undefined;
  readonly postDenyPrompt?: boolean;
  readonly loginQuestion?: PendingQuestion | null | undefined;
  readonly sessionSwitchBus?: EventTarget;
  readonly draft?: ComposerDraft | undefined;
  readonly conversationBlocks?: readonly ConversationBlock[] | undefined;
  readonly onSendStart?: UseComposerControllerParams["onSendStart"];
  readonly quotes: readonly ComposerQuote[];
  readonly onRemoveQuote: (index: number) => void;
  readonly onQuotesSent: (sentQuotes: readonly ComposerQuote[]) => void;
  readonly onBackToCurrentSession: () => void;
  readonly onOpenTerminalFallback: () => void;
  readonly onMessageSent: (output: SendAgentMessageOutput, sentText: string) => void;
  readonly onTransientSendFailure?: ((entry: PendingRetryMessageInput) => void) | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function ComposerBelowNotices(props: {
  readonly locale: Locale;
  readonly isLocked: boolean;
  readonly ctrl: ComposerController;
  readonly stop: StopAgentController;
  readonly onRetrySend: () => void;
}): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const retryButtonClass =
    "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-md border border-border-strong bg-transparent px-2 py-1 text-caption leading-tight font-semibold text-text-primary hover:bg-bg-raised disabled:cursor-not-allowed disabled:opacity-50 lg:inline lg:min-h-0 lg:min-w-0 lg:px-1.5 lg:py-0.5";

  return (
    <>
      {props.ctrl.droppedImageCount > 0 ? (
        <div
          className="px-1.5 text-caption leading-body text-text-secondary"
          data-testid="composer-dropped-images-notice"
          role="status"
        >
          {t(props.locale, "draft_restore.dropped_images", { count: props.ctrl.droppedImageCount })}
        </div>
      ) : null}
      <ComposerStopFeedback locale={props.locale} stop={props.stop} />
      {props.ctrl.errorCode !== null ? (
        props.ctrl.errorCode === "INTERNAL_ERROR" && props.ctrl.errorDetail !== null ? (
          <DetailedErrorAlert locale={props.locale} detail={props.ctrl.errorDetail} variant="inline" testId="composer-error" />
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 px-1.5 text-caption leading-body text-danger-fg" data-testid="composer-error" role="alert">
            <span className="shrink-0 leading-tight" aria-hidden="true">{t(props.locale, "conversation.error_marker")}</span>
            <span className="min-w-0 wrap-anywhere">{formatBoardApiError(props.locale, props.ctrl.errorCode, { suppressTailscaleHint })}</span>
            {props.ctrl.errorCode === "TERMINAL_NOT_READY" ? (
              props.ctrl.hasFailedImage ? (
                <button type="button" className={retryButtonClass} data-testid="composer-retry-upload-button" disabled={props.isLocked || props.ctrl.sending} onClick={props.ctrl.retryFailedImages}>
                  {t(props.locale, "conversation.composer_retry_upload")}
                </button>
              ) : (
                <button type="button" className={retryButtonClass} data-testid="composer-retry-button" disabled={!props.ctrl.canSubmit} onClick={props.onRetrySend}>
                  {t(props.locale, "conversation.composer_retry_send")}
                </button>
              )
            ) : null}
          </div>
        )
      ) : null}
    </>
  );
}

function handleComposerDrop(
  event: DragEvent<HTMLFormElement>,
  ctrl: { readonly addFiles: (files: readonly File[]) => void },
): void {
  const dropped = extractClipboardImageFiles(event.dataTransfer);
  if (dropped.length > 0) {
    event.preventDefault();
    ctrl.addFiles(dropped);
  }
}

function ComposerAttachmentStrips(props: {
  readonly locale: Locale;
  readonly isInputBlocked: boolean;
  readonly quotes: readonly ComposerQuote[];
  readonly ctrl: ComposerController;
  readonly onRemoveQuote: (index: number) => void;
}): ReactElement {
  const { isInputBlocked } = props;
  return (
    <>
      <ComposerQuoteStrip locale={props.locale} quotes={props.quotes} disabled={isInputBlocked || props.ctrl.sending} onRemoveQuote={props.onRemoveQuote} />
      <ComposerImageStrip
        locale={props.locale} images={props.ctrl.images} disabled={isInputBlocked || props.ctrl.sending}
        canRetry={!isInputBlocked && !props.ctrl.sending} onRetry={props.ctrl.retryImage} onRemove={props.ctrl.removeImage}
      />
    </>
  );
}

export function MessageComposer(props: MessageComposerProps): ReactElement {
  const { locale, agent } = props;
  const isDisconnected = props.isDisconnected === true;
  const postDenyPrompt = props.postDenyPrompt === true;
  const lockInfo = getComposerLockInfo(locale, agent, props.viewingPreviousSession, postDenyPrompt, props.loginQuestion ?? null);
  const isInputBlocked = lockInfo !== null || isDisconnected;
  const agentName = agent !== null ? formatAgentDisplayName(locale, agent) : "";
  const ctrl = useComposerController({
    apiBundle: props.apiBundle, agent,
    isLocked: isInputBlocked, postDenyUnlock: postDenyPrompt, quotes: props.quotes, conversationBlocks: props.conversationBlocks, draft: props.draft, onSendStart: props.onSendStart,
    onQuotesSent: props.onQuotesSent, onMessageSent: props.onMessageSent,
    onTransientSendFailure: props.onTransientSendFailure,
    onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });
  const stop = useStopAgentController({
    apiBundle: props.apiBundle, agent, isLocked: isInputBlocked, sending: ctrl.sending,
    ...(props.sessionSwitchBus !== undefined ? { sessionSwitchBus: props.sessionSwitchBus } : {}),
    onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });
  const submitMessage = (): void => { stop.clearFeedback(); ctrl.send(); };

  return (
    <form
      className="message-composer shrink-0" data-testid="message-composer"
      onDragOver={(e) => { if (!isInputBlocked) e.preventDefault(); }}
      onDrop={(e) => { if (!isInputBlocked) handleComposerDrop(e, ctrl); }}
      onSubmit={(e) => { e.preventDefault(); submitMessage(); }}
    >
      <div className="mx-auto flex w-full max-w-(--size-desktop-content-max) min-w-0 flex-col gap-1.5">
        <ComposerAttachmentStrips locale={locale} isInputBlocked={isInputBlocked} quotes={props.quotes} ctrl={ctrl} onRemoveQuote={props.onRemoveQuote} />
        {lockInfo !== null ? (
          <ComposerLockBanner locale={locale} lockInfo={lockInfo} onBackToCurrentSession={props.onBackToCurrentSession} onOpenTerminalFallback={props.onOpenTerminalFallback} />
        ) : (
          <ComposerInputBar
            locale={locale} apiBundle={props.apiBundle} agent={agent} agentName={agentName} projectName={props.projectName}
            isLocked={isInputBlocked} isDisconnected={isDisconnected} postDenyPrompt={postDenyPrompt}
            quotes={props.quotes} ctrl={ctrl} stop={stop} onSubmitMessage={submitMessage}
            onUnauthorized={props.onUnauthorized} onVersionMismatch={props.onVersionMismatch}
          />
        )}
        <ComposerBelowNotices locale={locale} isLocked={isInputBlocked} ctrl={ctrl} stop={stop} onRetrySend={submitMessage} />
      </div>
      <ComposerStopConfirmDialog locale={locale} agentName={agentName} stop={stop} />
    </form>
  );
}
