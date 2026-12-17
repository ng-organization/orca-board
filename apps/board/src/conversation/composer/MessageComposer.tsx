import {
  type AgentSummary,
  type SendAgentMessageOutput,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import {
  type DragEvent,
  type ReactElement,
} from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { extractClipboardImageFiles } from "./image-attachments.ts";
import { formatAgentDisplayName, formatBoardApiError } from "../../agents/state/labels.ts";
import type { OwnerSendClient } from "./owner-send-client.ts";
import type { ComposerQuote } from "./composer-quote-format.ts";
import type { QueuedTrayItem } from "../session/conversation-queue-view.ts";
import {
  useComposerController,
  type ComposerController,
} from "./use-composer.ts";
import {
  ComposerImageStrip,
  ComposerLockBanner,
  getComposerLockInfo,
} from "./ComposerLockBanner.tsx";
import { ComposerInputBar } from "./ComposerInputBar.tsx";
import { ComposerQueuedTray } from "./ComposerQueuedTray.tsx";

export interface MessageComposerProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly ownerSendClient: OwnerSendClient;
  readonly agent: AgentSummary | null;
  readonly viewingPreviousSession: boolean;
  readonly queuedItems?: readonly QueuedTrayItem[];
  readonly quotes: readonly ComposerQuote[];
  readonly onRemoveQuote: (index: number) => void;
  readonly onQuotesSent: (sentQuotes: readonly ComposerQuote[]) => void;
  readonly onBackToCurrentSession: () => void;
  readonly onOpenTerminalFallback: () => void;
  readonly onMessageSent: (
    output: SendAgentMessageOutput,
    sentText: string,
  ) => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function ComposerQuoteCard(props: {
  readonly locale: Locale;
  readonly quote: ComposerQuote;
  readonly index: number;
  readonly disabled: boolean;
  readonly onRemove: (index: number) => void;
}): ReactElement {
  const { locale, quote, index, disabled, onRemove } = props;
  const cardClass = quote.fromCode
    ? "composer-quote-card composer-quote-card--code"
    : "composer-quote-card";
  const textClass = quote.fromCode
    ? "composer-quote-text composer-quote-text--code"
    : "composer-quote-text";
  return (
    <div className={cardClass} data-testid={`composer-quote-${String(index)}`}>
      <p
        className={textClass}
        title={t(locale, "conversation.raw_text", { text: quote.text })}
      >
        {t(locale, "conversation.raw_text", { text: quote.text })}
      </p>
      <button
        type="button"
        className="composer-quote-remove"
        disabled={disabled}
        aria-label={t(locale, "conversation.composer_remove_quote_aria")}
        onClick={() => { onRemove(index); }}
      >
        <span className="remove-icon" aria-hidden="true" />
      </button>
    </div>
  );
}

function ComposerQuoteStrip(props: {
  readonly locale: Locale;
  readonly quotes: readonly ComposerQuote[];
  readonly disabled: boolean;
  readonly onRemoveQuote: (index: number) => void;
}): ReactElement | null {
  if (props.quotes.length === 0) return null;
  const seenCounts = new Map<string, number>();
  const keyedQuotes = props.quotes.map((quote, index) => {
    const baseKey = `${quote.fromCode ? "code" : "text"}:${quote.text}`;
    const occurrence = seenCounts.get(baseKey) ?? 0;
    seenCounts.set(baseKey, occurrence + 1);
    return { quote, index, key: `${baseKey}#${String(occurrence)}` };
  });
  return (
    <div
      className="composer-quote-strip"
      data-testid="composer-quote-strip"
      role="region"
      aria-label={t(props.locale, "conversation.composer_quotes_aria")}
    >
      {keyedQuotes.map(({ quote, index, key }) => (
        <ComposerQuoteCard
          key={key}
          locale={props.locale}
          quote={quote}
          index={index}
          disabled={props.disabled}
          onRemove={props.onRemoveQuote}
        />
      ))}
    </div>
  );
}

function ComposerBelowNotices(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary | null;
  readonly lockInfo: ReturnType<typeof getComposerLockInfo>;
  readonly ctrl: ComposerController;
}): ReactElement {
  return (
    <>
      {props.ctrl.errorCode !== null ? (
        <div className="composer-error-row" data-testid="composer-error" role="alert">
          <span className="composer-error-icon" aria-hidden="true" />
          <span>{formatBoardApiError(props.locale, props.ctrl.errorCode)}</span>
          {props.ctrl.errorCode === "TERMINAL_NOT_READY" ? (
            props.ctrl.hasFailedImage ? (
              <button
                type="button"
                className="composer-error-retry"
                data-testid="composer-retry-upload-button"
                disabled={props.lockInfo !== null || props.ctrl.sending}
                onClick={props.ctrl.retryFailedImages}
              >
                {t(props.locale, "conversation.composer_retry_upload")}
              </button>
            ) : (
              <button
                type="button"
                className="composer-error-retry"
                data-testid="composer-retry-button"
                disabled={!props.ctrl.canSubmit}
                onClick={props.ctrl.send}
              >
                {t(props.locale, "conversation.composer_retry_send")}
              </button>
            )
          ) : null}
        </div>
      ) : null}
      {props.lockInfo === null && props.agent !== null && props.agent.status === "working" ? (
        <p className="composer-working-hint" data-testid="composer-working-hint">
          {t(props.locale, "conversation.composer_working_hint")}
        </p>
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

function ComposerAboveBar(props: {
  readonly locale: Locale;
  readonly lockInfo: ReturnType<typeof getComposerLockInfo>;
  readonly queuedItems: readonly QueuedTrayItem[];
  readonly quotes: readonly ComposerQuote[];
  readonly ctrl: ComposerController;
  readonly onRemoveQuote: (index: number) => void;
  readonly onBackToCurrentSession: () => void;
  readonly onOpenTerminalFallback: () => void;
}): ReactElement {
  const isLocked = props.lockInfo !== null;
  return (
    <>
      <ComposerQueuedTray locale={props.locale} items={props.queuedItems} />
      {props.lockInfo !== null ? (
        <ComposerLockBanner
          locale={props.locale}
          lockInfo={props.lockInfo}
          onBackToCurrentSession={props.onBackToCurrentSession}
          onOpenTerminalFallback={props.onOpenTerminalFallback}
        />
      ) : null}
      <ComposerQuoteStrip
        locale={props.locale}
        quotes={props.quotes}
        disabled={isLocked || props.ctrl.sending}
        onRemoveQuote={props.onRemoveQuote}
      />
      <ComposerImageStrip
        locale={props.locale}
        images={props.ctrl.images}
        disabled={props.ctrl.sending}
        canRetry={!isLocked && !props.ctrl.sending}
        onRetry={props.ctrl.retryImage}
        onRemove={props.ctrl.removeImage}
      />
    </>
  );
}

export function MessageComposer(props: MessageComposerProps): ReactElement {
  const { locale, agent } = props;
  const lockInfo = getComposerLockInfo(locale, agent, props.viewingPreviousSession);
  const isLocked = lockInfo !== null;
  const ctrl = useComposerController({
    apiBundle: props.apiBundle,
    ownerSendClient: props.ownerSendClient,
    agent,
    isLocked,
    quotes: props.quotes,
    onQuotesSent: props.onQuotesSent,
    onMessageSent: props.onMessageSent,
    onUnauthorized: props.onUnauthorized,
    onVersionMismatch: props.onVersionMismatch,
  });

  return (
    <form
      className={`message-composer${isLocked ? " message-composer--locked" : ""}`}
      data-testid="message-composer"
      onDragOver={(e) => {
        if (!isLocked) e.preventDefault();
      }}
      onDrop={(e) => { handleComposerDrop(e, ctrl); }}
      onSubmit={(e) => {
        e.preventDefault();
        ctrl.send();
      }}
    >
      <div className="composer-inner">
        <ComposerAboveBar
          locale={locale}
          lockInfo={lockInfo}
          queuedItems={props.queuedItems ?? []}
          quotes={props.quotes}
          ctrl={ctrl}
          onRemoveQuote={props.onRemoveQuote}
          onBackToCurrentSession={props.onBackToCurrentSession}
          onOpenTerminalFallback={props.onOpenTerminalFallback}
        />
        <ComposerInputBar
          locale={locale}
          apiBundle={props.apiBundle}
          agent={agent}
          agentName={agent !== null ? formatAgentDisplayName(locale, agent) : ""}
          isLocked={isLocked}
          ctrl={ctrl}
          onUnauthorized={props.onUnauthorized}
          onVersionMismatch={props.onVersionMismatch}
        />
        <ComposerBelowNotices locale={locale} agent={agent} lockInfo={lockInfo} ctrl={ctrl} />
      </div>
    </form>
  );
}
