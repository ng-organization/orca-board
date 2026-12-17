import type {
  AgentId,
  ConversationBlock,
  ConversationSessionId,
  DividerBlock,
  MessageDeliveryState,
  ThinkingBlock,
  UnreadableBlock,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { memo, useState, type ReactElement } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import {
  AssistantReplyView,
  OptionalTruncatedLoader,
  OwnerMessageView,
} from "./ConversationMessageBubbles.tsx";
import { ToolCallCard } from "./ToolCallCard.tsx";

function ThinkingBlockView(props: {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly block: ThinkingBlock;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  const [expanded, setExpanded] = useState<boolean>(false);
  const { locale, block } = props;
  return (
    <div className="thinking-card" data-testid={`block-thinking-${block.id}`}>
      <button
        type="button"
        className="thinking-toggle"
        aria-expanded={expanded}
        data-testid={`thinking-toggle-${block.id}`}
        onClick={() => {
          setExpanded((prev) => !prev);
        }}
      >
        <span
          className={`disclosure-chevron${expanded ? " disclosure-chevron--open" : ""}`}
          aria-hidden="true"
        />
        <span>{t(locale, "conversation.thinking_toggle")}</span>
        {block.truncated ? (
          <span className="truncated-pill">
            {t(locale, "conversation.truncated_badge")}
          </span>
        ) : null}
      </button>
      {expanded ? (
        <div className="thinking-body" data-testid={`thinking-body-${block.id}`}>
          <p className="message-paragraph">
            {t(locale, "conversation.raw_text", { text: block.text })}
          </p>
          <OptionalTruncatedLoader
            ctx={props}
            sessionId={block.sessionId}
            truncated={block.truncated}
            outputId={block.outputId}
          />
        </div>
      ) : null}
    </div>
  );
}

function DividerBlockView(props: {
  readonly locale: Locale;
  readonly block: DividerBlock;
  readonly onOpenSession: (sessionId: ConversationSessionId) => void;
}): ReactElement {
  const { locale, block, onOpenSession } = props;
  const label =
    block.reason === "compacted"
      ? t(locale, "conversation.divider_compacted")
      : t(locale, "conversation.divider_session_switched");
  return (
    <div className="conversation-divider" data-testid={`block-divider-${block.id}`}>
      <span className="conversation-divider-line" aria-hidden="true" />
      <span className="conversation-divider-label">{label}</span>
      {block.reason === "session_switched" && block.previousSessionId !== null ? (
        <button
          type="button"
          className="link-action-button"
          onClick={() => {
            if (block.previousSessionId !== null) {
              onOpenSession(block.previousSessionId);
            }
          }}
        >
          {t(locale, "conversation.view_previous_session")}
        </button>
      ) : null}
      <span className="conversation-divider-line" aria-hidden="true" />
    </div>
  );
}

function UnreadableBlockView(props: {
  readonly locale: Locale;
  readonly block: UnreadableBlock;
  readonly onOpenTerminalFallback: () => void;
}): ReactElement {
  return (
    <div
      className="unreadable-card"
      data-testid={`block-unreadable-${props.block.id}`}
    >
      <span>
        {t(props.locale, "conversation.unreadable_notice", {
          count: props.block.count,
        })}
      </span>
      <button
        type="button"
        className="link-action-button"
        onClick={props.onOpenTerminalFallback}
      >
        {t(props.locale, "conversation.view_terminal_screen")}
      </button>
    </div>
  );
}

export interface ConversationBlockItemProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly block: ConversationBlock;
  readonly resolvedDeliveryState: MessageDeliveryState | undefined;
  readonly isLastOwnerMessage: boolean;
  readonly onOpenSession: (sessionId: ConversationSessionId) => void;
  readonly onOpenTerminalFallback: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onQuote?: (quote: ComposerQuote) => void;
}

function ConversationBlockItemView(
  props: ConversationBlockItemProps,
): ReactElement {
  const { block, locale, apiBundle, agentId, onUnauthorized, onVersionMismatch } =
    props;
  const common = { locale, apiBundle, agentId, onUnauthorized, onVersionMismatch };
  switch (block.kind) {
    case "owner_message":
      return (
        <OwnerMessageView
          {...common}
          block={block}
          resolvedDeliveryState={props.resolvedDeliveryState}
          isLastOwnerMessage={props.isLastOwnerMessage}
        />
      );
    case "assistant_reply":
      return (
        <AssistantReplyView
          {...common}
          block={block}
          {...(props.onQuote !== undefined ? { onQuote: props.onQuote } : {})}
        />
      );
    case "thinking":
      return <ThinkingBlockView {...common} block={block} />;
    case "tool_call":
      return <ToolCallCard {...common} block={block} />;
    case "divider":
      return (
        <DividerBlockView
          locale={locale}
          block={block}
          onOpenSession={props.onOpenSession}
        />
      );
    case "unreadable":
      return (
        <UnreadableBlockView
          locale={locale}
          block={block}
          onOpenTerminalFallback={props.onOpenTerminalFallback}
        />
      );
  }
}

export const ConversationBlockItem = memo(ConversationBlockItemView);
