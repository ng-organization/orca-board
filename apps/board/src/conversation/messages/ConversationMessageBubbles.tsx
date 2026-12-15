import type {
  AgentId,
  AssistantReplyBlock,
  ConversationCursor,
  ConversationSessionId,
  MessageDeliveryState,
  OutputRefId,
  OwnerMessageBlock,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useMutation } from "@tanstack/react-query";
import { useState, type ReactElement } from "react";
import { formatBoardApiError, formatDeliveryStateLabel } from "../../agents/labels.ts";
import { SafeMarkdown } from "../../shared/SafeMarkdown.tsx";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api-client.ts";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import type { TrackedOutboundMessage } from "../session/conversation-store.ts";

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
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface LoadedOutputState {
  readonly chunks: readonly string[];
  readonly hasMore: boolean;
  readonly nextCursor: ConversationCursor | null;
  readonly errorCode: BoardApiErrorCode | null;
}

function useTruncatedOutputLoader(props: TruncatedOutputLoaderProps) {
  const [state, setState] = useState<LoadedOutputState>({
    chunks: [], hasMore: true, nextCursor: null, errorCode: null,
  });
  const loadMutation = useMutation({
    mutationFn: (cursor: ConversationCursor | null) =>
      props.apiBundle.client.conversations.getOutput({
        agentId: props.agentId, outputId: props.outputId, sessionId: props.sessionId,
        ...(cursor !== null ? { cursor } : {}),
      }),
    onSuccess: (res) => {
      setState((prev) => ({
        chunks: [...prev.chunks, res.content], hasMore: res.hasMore,
        nextCursor: res.nextCursor, errorCode: null,
      }));
    },
    onError: (err: unknown) => {
      const code = classifyApiError(err);
      if (code === "UNAUTHORIZED") props.onUnauthorized();
      else if (code === "CONTRACT_VERSION_MISMATCH") props.onVersionMismatch();
      else setState((prev) => ({ ...prev, errorCode: code }));
    },
  });
  return { state, loadMutation };
}

export function TruncatedOutputLoader(props: TruncatedOutputLoaderProps): ReactElement {
  const { state, loadMutation } = useTruncatedOutputLoader(props);
  const loadedAny = state.chunks.length > 0;
  const buttonLabel = loadMutation.isPending
    ? t(props.locale, "conversation.loading_full_content")
    : loadedAny
      ? t(props.locale, "conversation.load_more_content")
      : t(props.locale, "conversation.load_full_content");

  return (
    <div className="truncated-loader" data-testid={props.testId}>
      {loadedAny ? (
        <pre className="truncated-full-pre" data-testid="loaded-full-output">
          {t(props.locale, "conversation.raw_text", { text: state.chunks.join("") })}
        </pre>
      ) : null}
      {state.errorCode !== null ? (
        <p className="inline-error-text" role="alert">
          {formatBoardApiError(props.locale, state.errorCode)}
        </p>
      ) : null}
      {state.hasMore ? (
        <button
          type="button" className="link-action-button" data-testid="load-full-output-button"
          disabled={loadMutation.isPending}
          onClick={() => { loadMutation.mutate(state.nextCursor); }}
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
}): ReactElement | null {
  if (!props.truncated || props.outputId === null) return null;
  return (
    <TruncatedOutputLoader
      locale={props.ctx.locale}
      apiBundle={props.ctx.apiBundle}
      agentId={props.ctx.agentId}
      sessionId={props.sessionId}
      outputId={props.outputId}
      onUnauthorized={props.ctx.onUnauthorized}
      onVersionMismatch={props.ctx.onVersionMismatch}
    />
  );
}

function OwnerMessageFooter(props: {
  readonly locale: Locale;
  readonly id: string;
  readonly loadedSkill: string | undefined;
  readonly imageCount: number;
  readonly delivery: MessageDeliveryState | undefined;
  readonly isLastOwnerMessage: boolean;
}): ReactElement | null {
  const { locale, id, loadedSkill, imageCount, delivery, isLastOwnerMessage } = props;
  if (loadedSkill === undefined && imageCount === 0 && delivery === undefined) return null;
  return (
    <div className="chat-message-footer">
      {loadedSkill !== undefined ? (
        <span className="chat-loaded-skill" data-testid={`loaded-skill-${id}`}>
          {t(locale, "conversation.loaded_skill", { skill: loadedSkill })}
        </span>
      ) : null}
      {imageCount > 0 ? (
        <span className="chat-image-count">
          {t(locale, "conversation.owner_image_count", { count: imageCount })}
        </span>
      ) : null}
      {delivery !== undefined ? (
        <span
          className={`delivery-badge delivery-badge--${delivery}${isLastOwnerMessage ? " delivery-badge--latest" : ""}`}
          data-testid={`delivery-badge-${id}`}
        >
          {formatDeliveryStateLabel(locale, delivery)}
        </span>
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
    <article className="chat-message chat-message--owner" data-testid={`block-owner-${block.id}`}>
      <span className="chat-role-label sr-only">{t(locale, "conversation.role_owner")}</span>
      <div className="chat-owner-bubble">
        {block.text.length > 0 ? (
          <p className="message-paragraph">{t(locale, "conversation.raw_text", { text: block.text })}</p>
        ) : null}
        <OptionalTruncatedLoader ctx={props} sessionId={block.sessionId} truncated={block.truncated} outputId={block.outputId} />
      </div>
      <OwnerMessageFooter
        locale={locale}
        id={block.id}
        loadedSkill={block.loadedSkill}
        imageCount={block.imageCount}
        delivery={delivery}
        isLastOwnerMessage={isLastOwnerMessage}
      />
    </article>
  );
}

export function TrackedOutboundBubble(props: {
  readonly locale: Locale;
  readonly message: TrackedOutboundMessage;
  readonly isLastOwnerMessage: boolean;
}): ReactElement {
  const { locale, message, isLastOwnerMessage } = props;
  return (
    <article className="chat-message chat-message--owner" data-testid={`outbound-msg-${message.messageId}`}>
      <span className="chat-role-label sr-only">{t(locale, "conversation.role_owner")}</span>
      <div className="chat-owner-bubble">
        {message.text.length > 0 ? (
          <p className="message-paragraph">{t(locale, "conversation.raw_text", { text: message.text })}</p>
        ) : null}
      </div>
      <OwnerMessageFooter
        locale={locale}
        id={message.messageId}
        loadedSkill={undefined}
        imageCount={message.imageCount}
        delivery={message.deliveryState}
        isLastOwnerMessage={isLastOwnerMessage}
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
  return (
    <article
      className={`chat-message chat-message--assistant${block.isError ? " chat-message--error" : ""}`}
      data-testid={`block-assistant-${block.id}`}
      data-quote-reply={onQuote !== undefined ? "true" : undefined}
    >
      <span className="chat-role-label sr-only">{t(locale, "conversation.role_assistant")}</span>
      <div className="chat-assistant-body">
        {block.truncated ? (
          <div className="chat-message-flags">
            <span className="truncated-pill">{t(locale, "conversation.truncated_badge")}</span>
          </div>
        ) : null}
        <SafeMarkdown
          className="message-text-content"
          codeBlockClassName="message-code-block"
          content={t(locale, "conversation.raw_text", { text: block.text })}
        />
        <OptionalTruncatedLoader ctx={props} sessionId={block.sessionId} truncated={block.truncated} outputId={block.outputId} />
      </div>
    </article>
  );
}
