import type {
  AgentId, AssistantReplyBlock, ConversationCursor, ConversationSessionId,
  MessageDeliveryState, OutputRefId, OwnerMessageBlock,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useState, type ReactElement } from "react";
import { formatBoardApiError, formatDeliveryStateLabel } from "../../agents/state/labels.ts";
import {
  classifyApiError, extractInternalErrorDetail,
  type BoardApiClientBundle, type BoardApiErrorCode, type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { SafeMarkdown } from "../../shared/shell/SafeMarkdown.tsx";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import { parseLeadingQuotedMessage, type ComposerQuote } from "../composer/composer-quote-format.ts";
import type { QueuedTrayItem } from "../session/conversation-queue-view.ts";
import { trimCodeBlankEdgeLines } from "./quote-selection-dom.ts";

export interface BlockLoaderContext {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface TruncatedOutputLoaderProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId;
  readonly outputId: OutputRefId;
  readonly testId?: string;
  readonly quotable?: boolean;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface LoadedOutputState {
  readonly chunks: readonly string[];
  readonly hasMore: boolean;
  readonly nextCursor: ConversationCursor | null;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
}

const OWNER_BUBBLE_CLASS =
  "max-w-(--size-owner-bubble-max-mobile) rounded-xl rounded-br-sm border-0 bg-bg-raised px-3 py-2 text-body leading-body text-text-primary md:max-w-(--size-owner-bubble-max-desktop)";

function useTruncatedOutputLoader(props: TruncatedOutputLoaderProps) {
  const [state, setState] = useState<LoadedOutputState>({ chunks: [], hasMore: true, nextCursor: null, errorCode: null, errorDetail: null });
  const loadMutation = useMutation({
    mutationFn: (cursor: ConversationCursor | null) =>
      props.apiBundle.client.conversations.getOutput({
        agentId: props.agentId, outputId: props.outputId, sessionId: props.sessionId, ...(cursor !== null ? { cursor } : {}),
      }),
    onSuccess: (res) => {
      setState((prev) => ({ chunks: [...prev.chunks, res.content], hasMore: res.hasMore, nextCursor: res.nextCursor, errorCode: null, errorDetail: null }));
    },
    onError: (err: unknown) => {
      const code = classifyApiError(err);
      if (code === "UNAUTHORIZED") props.onUnauthorized();
      else if (code === "CONTRACT_VERSION_MISMATCH") props.onVersionMismatch();
      else setState((prev) => ({ ...prev, errorCode: code, errorDetail: extractInternalErrorDetail(err) }));
    },
  });
  return { state, loadMutation };
}

function TruncatedOutputLoader(props: TruncatedOutputLoaderProps): ReactElement {
  const { state, loadMutation } = useTruncatedOutputLoader(props);
  const loadedAny = state.chunks.length > 0;
  const buttonLabel = loadMutation.isPending
    ? t(props.locale, "conversation.loading_full_content")
    : loadedAny
      ? t(props.locale, "conversation.load_more_content")
      : t(props.locale, "conversation.load_full_content");

  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  return (
    <div data-testid={props.testId} className="mt-1 flex min-w-0 flex-col gap-1.5">
      {loadedAny ? (
        <pre
          data-testid="loaded-full-output"
          data-quote-content={props.quotable === true ? "true" : undefined}
          className="m-0 max-h-(--size-code-pre-max-height) overflow-auto rounded-md bg-terminal-bg px-3 py-2 font-mono text-caption leading-body whitespace-pre-wrap break-words text-terminal-fg"
        >
          {t(props.locale, "conversation.raw_text", { text: state.chunks.join("") })}
        </pre>
      ) : null}
      {state.errorCode !== null ? (
        state.errorCode === "INTERNAL_ERROR" && state.errorDetail !== null ? (
          <DetailedErrorAlert locale={props.locale} detail={state.errorDetail} variant="inline" />
        ) : (
          <p role="alert" className="m-0 text-caption text-danger-fg">{formatBoardApiError(props.locale, state.errorCode, { suppressTailscaleHint })}</p>
        )
      ) : null}
      {state.hasMore ? (
        <button
          type="button"
          data-testid="load-full-output-button"
          disabled={loadMutation.isPending}
          onClick={() => { loadMutation.mutate(state.nextCursor); }}
          className="self-start cursor-pointer appearance-none border-0 bg-transparent px-1 py-0.5 font-sans text-caption font-semibold text-accent hover:underline disabled:cursor-not-allowed disabled:opacity-50"
        >
          {buttonLabel}
        </button>
      ) : null}
    </div>
  );
}

export function OptionalTruncatedLoader(props: {
  readonly ctx: BlockLoaderContext;
  readonly sessionId: ConversationSessionId;
  readonly truncated: boolean;
  readonly outputId: OutputRefId | null;
  readonly testId?: string;
  readonly quotable?: boolean;
}): ReactElement | null {
  if (!props.truncated || props.outputId === null) return null;
  return (
    <TruncatedOutputLoader
      locale={props.ctx.locale} apiBundle={props.ctx.apiBundle} agentId={props.ctx.agentId}
      sessionId={props.sessionId} outputId={props.outputId}
      {...(props.testId !== undefined ? { testId: props.testId } : {})}
      {...(props.quotable !== undefined ? { quotable: props.quotable } : {})}
      onUnauthorized={props.ctx.onUnauthorized} onVersionMismatch={props.ctx.onVersionMismatch}
    />
  );
}

function OwnerMessageFooter(props: {
  readonly locale: Locale;
  readonly loadedSkill?: string | undefined;
  readonly loadedSkillTestId?: string | undefined;
  readonly imageCount: number;
  readonly delivery: MessageDeliveryState | undefined;
  readonly deliveryTestId: string;
  readonly isLastOwnerMessage: boolean;
}): ReactElement | null {
  const { locale, loadedSkill, loadedSkillTestId, imageCount, delivery, deliveryTestId, isLastOwnerMessage } = props;
  if (loadedSkill === undefined && imageCount === 0 && delivery === undefined) return null;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 bg-transparent text-caption leading-tight text-text-muted">
      {loadedSkill !== undefined ? (
        <span data-testid={loadedSkillTestId} className="text-text-muted">{t(locale, "conversation.loaded_skill", { skill: loadedSkill })}</span>
      ) : null}
      {imageCount > 0 ? (
        <span className="text-text-muted">{t(locale, "conversation.owner_image_count", { count: imageCount })}</span>
      ) : null}
      {delivery !== undefined ? (
        <span
          data-testid={deliveryTestId}
          className={mergeClassNames("bg-transparent p-0 font-medium", isLastOwnerMessage ? "text-accent" : "text-text-muted")}
        >
          {formatDeliveryStateLabel(locale, delivery)}
        </span>
      ) : null}
    </div>
  );
}

function OwnerBubbleText(props: {
  readonly locale: Locale;
  readonly text: string;
}): ReactElement | null {
  const { locale, text } = props;
  if (text.length === 0) return null;
  const parsed = parseLeadingQuotedMessage(text);
  if (parsed.quotes.length === 0) {
    return (
      <p className="m-0 whitespace-pre-wrap break-words">
        {t(locale, "conversation.raw_text", { text })}
      </p>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {parsed.quotes.map((quote, index) => (
        <div
          key={`${String(index)}:${quote.previewLine}`}
          className="flex min-w-0 items-center gap-1.5"
        >
          <span
            aria-hidden="true"
            className="h-3.5 w-0.5 shrink-0 rounded-full bg-border-strong"
          />
          <span
            className={mergeClassNames(
              "min-w-0 flex-1 truncate text-caption leading-tight text-text-muted",
              quote.fromCode && "font-mono",
            )}
          >
            {t(locale, "conversation.raw_text", { text: quote.previewLine })}
          </span>
        </div>
      ))}
      {parsed.body.length > 0 ? (
        <p className="m-0 whitespace-pre-wrap break-words">
          {t(locale, "conversation.raw_text", { text: parsed.body })}
        </p>
      ) : null}
    </div>
  );
}

export function OwnerMessageView(
  props: BlockLoaderContext & {
    readonly block: OwnerMessageBlock;
    readonly resolvedDeliveryState: MessageDeliveryState | undefined;
    readonly isLastOwnerMessage: boolean;
  },
): ReactElement {
  const { locale, block, resolvedDeliveryState, isLastOwnerMessage } = props;
  const delivery = resolvedDeliveryState ?? block.deliveryState;
  return (
    <article data-testid={`block-owner-${block.id}`} className="relative flex w-full min-w-0 flex-col items-end gap-1">
      <span className="sr-only top-0 left-0 m-0">{t(locale, "conversation.role_owner")}</span>
      <div className={OWNER_BUBBLE_CLASS}>
        <OwnerBubbleText locale={locale} text={block.text} />
        <OptionalTruncatedLoader ctx={props} sessionId={block.sessionId} truncated={block.truncated} outputId={block.outputId} />
      </div>
      <OwnerMessageFooter
        locale={locale} loadedSkill={block.loadedSkill} loadedSkillTestId={`loaded-skill-${block.id}`}
        imageCount={block.imageCount} delivery={delivery} deliveryTestId={`delivery-badge-${block.id}`}
        isLastOwnerMessage={isLastOwnerMessage}
      />
    </article>
  );
}

export function QueuedOwnerMessageView(props: {
  readonly locale: Locale;
  readonly item: QueuedTrayItem;
  readonly isLastOwnerMessage: boolean;
}): ReactElement {
  const { locale, item, isLastOwnerMessage } = props;
  return (
    <article data-testid={item.testId} className="relative flex w-full min-w-0 flex-col items-end gap-1">
      <span className="sr-only top-0 left-0 m-0">{t(locale, "conversation.role_owner")}</span>
      <div className={OWNER_BUBBLE_CLASS}>
        <OwnerBubbleText locale={locale} text={item.text} />
      </div>
      <OwnerMessageFooter
        locale={locale} imageCount={item.imageCount} delivery={item.deliveryState}
        deliveryTestId={item.badgeTestId} isLastOwnerMessage={isLastOwnerMessage}
      />
    </article>
  );
}

export function AssistantReplyView(
  props: BlockLoaderContext & {
    readonly block: AssistantReplyBlock;
    readonly onQuote?: (quote: ComposerQuote) => void;
  },
): ReactElement {
  const { locale, block, onQuote } = props;
  const quoteCodeCallback = useCallback(
    (codeText: string): void => {
      if (onQuote === undefined) return;
      const trimmed = trimCodeBlankEdgeLines(codeText);
      if (trimmed.length > 0) onQuote({ text: trimmed, fromCode: true });
    },
    [onQuote],
  );
  const handleQuoteCode = onQuote !== undefined ? quoteCodeCallback : undefined;

  return (
    <article
      data-testid={`block-assistant-${block.id}`}
      data-quote-reply={onQuote !== undefined ? "true" : undefined}
      className="relative flex w-full min-w-0 flex-col items-start gap-1"
    >
      <span className="sr-only top-0 left-0 m-0">{t(locale, "conversation.role_assistant")}</span>
      <div
        className={mergeClassNames(
          "w-full max-w-full min-w-0",
          block.isError ? "rounded-md border-l-2 border-solid border-danger-solid bg-danger-bg px-3 py-2" : "border-0 bg-transparent p-0",
        )}
      >
        {block.truncated ? (
          <div className="mb-1 flex items-center gap-2">
            <span className="shrink-0 rounded-full bg-status-waiting-bg px-1.5 py-px text-caption leading-tight font-semibold whitespace-nowrap text-status-waiting-fg">
              {t(locale, "conversation.truncated_badge")}
            </span>
          </div>
        ) : null}
        <div data-quote-content="true" className="w-full min-w-0">
          <SafeMarkdown
            locale={locale}
            codeBlockClassName="message-code-block"
            content={t(locale, "conversation.raw_text", { text: block.text })}
            onQuoteCode={handleQuoteCode}
          />
        </div>
        <OptionalTruncatedLoader ctx={props} sessionId={block.sessionId} truncated={block.truncated} outputId={block.outputId} quotable />
      </div>
    </article>
  );
}
