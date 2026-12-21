import type {
  AgentId,
  ConversationSessionId,
  DividerBlock,
  MessageDeliveryState,
  ThinkingBlock,
  UnreadableBlock,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { memo, useState, type ReactElement } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  ShellCollapsiblePanel,
  ShellCollapsibleRoot,
  ShellCollapsibleTrigger,
} from "../../shared/shell/ShellCollapsible.tsx";
import type { NonToolConversationBlock } from "../activity/activity-grouping.ts";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import { OptionalTruncatedLoader } from "../session/TruncatedOutputLoader.tsx";
import {
  AssistantReplyView,
  OwnerMessageView,
} from "./ConversationMessageBubbles.tsx";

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
    <div
      data-testid={`block-thinking-${block.id}`}
      className="w-full min-w-0 border-0 bg-transparent"
    >
      <ShellCollapsibleRoot
        open={expanded}
        onOpenChange={setExpanded}
        className="w-full min-w-0"
      >
        <ShellCollapsibleTrigger
          testId={`thinking-toggle-${block.id}`}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-left font-sans text-caption leading-tight whitespace-nowrap text-text-secondary hover:bg-bg-hover"
        >
          <span
            className={mergeClassNames(
              "disclosure-chevron shrink-0",
              expanded && "disclosure-chevron--open",
            )}
            aria-hidden="true"
          />
          <span>{t(locale, "conversation.thinking_toggle")}</span>
          {block.truncated ? (
            <span className="shrink-0 rounded-full bg-status-waiting-bg px-1.5 py-px text-caption leading-tight font-semibold whitespace-nowrap text-status-waiting-fg">
              {t(locale, "conversation.truncated_badge")}
            </span>
          ) : null}
        </ShellCollapsibleTrigger>
        <ShellCollapsiblePanel>
          {expanded ? (
            <div
              data-testid={`thinking-body-${block.id}`}
              className="mt-1 ml-2 flex min-w-0 flex-col gap-2 border-l border-solid border-border-strong py-1 pl-3"
            >
              <p className="m-0 text-caption leading-body whitespace-pre-wrap break-words text-text-secondary">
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
        </ShellCollapsiblePanel>
      </ShellCollapsibleRoot>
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
    <div
      data-testid={`block-divider-${block.id}`}
      className="my-1.5 flex items-center gap-2 text-caption text-text-muted"
    >
      <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
      <span>{label}</span>
      {block.reason === "session_switched" && block.previousSessionId !== null ? (
        <button
          type="button"
          onClick={() => {
            if (block.previousSessionId !== null) {
              onOpenSession(block.previousSessionId);
            }
          }}
          className="cursor-pointer appearance-none border-0 bg-transparent px-1 py-0.5 font-sans text-caption font-semibold text-accent hover:underline"
        >
          {t(locale, "conversation.view_previous_session")}
        </button>
      ) : null}
      <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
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
      data-testid={`block-unreadable-${props.block.id}`}
      className="flex flex-wrap items-center gap-2 border-0 bg-transparent py-1 text-caption text-text-muted"
    >
      <span>
        {t(props.locale, "conversation.unreadable_notice", {
          count: props.block.count,
        })}
      </span>
      <button
        type="button"
        onClick={props.onOpenTerminalFallback}
        className="cursor-pointer appearance-none border-0 bg-transparent px-1 py-0.5 font-sans text-caption font-semibold text-accent hover:underline"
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
  readonly block: NonToolConversationBlock;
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
