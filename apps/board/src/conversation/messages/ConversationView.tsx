import {
  extractMachineCode,
  type AgentId,
  type AgentSummary,
  type ConversationSessionId,
  type TerminalId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useCallback, useState, type ReactElement } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";
import {
  formatAgentDisplayName,
  formatBoardApiError,
  formatFallbackReasonLabel,
} from "../../agents/state/labels.ts";
import type { OwnerSendClient } from "../composer/owner-send-client.ts";
import type { ComposerQuote, QuoteDraftsController } from "../composer/composer-quote-format.ts";
import { selectQueuedTrayItems } from "../session/conversation-queue-view.ts";
import { useConversation } from "../session/use-conversation.ts";
import { ConversationHeaderBar } from "../header/ConversationHeaderBar.tsx";
import { ConversationMessageList } from "./ConversationMessageList.tsx";
import { MessageComposer } from "../composer/MessageComposer.tsx";
import { SessionSelector } from "../session/SessionSelector.tsx";
import { TerminalScreenView } from "../../terminals/screen/TerminalScreenView.tsx";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { ConversationQuestions } from "../../questions/ConversationQuestions.tsx";
import type { QuestionsController } from "../../questions/use-questions.ts";

export interface ConversationViewProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly ownerSendClient: OwnerSendClient;
  readonly conversationStreamAdapter: ConversationStreamAdapter;
  readonly terminalScreenStreamAdapter?: TerminalScreenStreamAdapter;
  readonly questionsController: QuestionsController;
  readonly quotesController: QuoteDraftsController;
  readonly referenceNowMs: number;
  readonly agentId: AgentId;
  readonly agent: AgentSummary | null;
  readonly isDisconnected?: boolean;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onBack: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function ConversationStatusBanners(props: {
  readonly locale: Locale;
  readonly agentExited: boolean;
  readonly viewingPrevious: boolean;
  readonly errorCode: ReturnType<typeof useConversation>["snapshot"]["errorCode"];
  readonly onBackToCurrent: () => void;
}): ReactElement {
  return (
    <>
      {props.viewingPrevious ? (
        <div className="detail-notice detail-notice--info previous-session-banner" data-testid="previous-session-banner">
          <span>{t(props.locale, "conversation.viewing_previous_banner")}</span>
          <button type="button" className="secondary-button" data-testid="back-to-current-session-button" onClick={props.onBackToCurrent}>
            {t(props.locale, "conversation.back_to_current_session")}
          </button>
        </div>
      ) : null}
      {props.agentExited ? (
        <div className="detail-notice detail-notice--warning" role="status">
          {t(props.locale, "conversation.agent_exited_notice")}
        </div>
      ) : null}
      {props.errorCode !== null ? (
        <div className="detail-notice detail-notice--error" data-testid="conversation-error" role="alert">
          {formatBoardApiError(props.locale, props.errorCode)}
        </div>
      ) : null}
    </>
  );
}

function ConversationStageBody(props: {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly terminalScreenStreamAdapter: TerminalScreenStreamAdapter | undefined;
  readonly agentId: AgentId;
  readonly agent: AgentSummary | null;
  readonly conv: ReturnType<typeof useConversation>;
  readonly onSelectSession: ReturnType<typeof useConversation>["selectSession"];
  readonly manualTerminalMode: boolean;
  readonly scrollNonce: number;
  readonly onOpenTerminal: () => void;
  readonly onQuote: (quote: ComposerQuote) => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  const { locale, apiBundle, agentId, agent, conv, manualTerminalMode } = props;
  const isFallbackMode = conv.snapshot.mode === "terminal_fallback";
  const fallbackTerminalId = conv.snapshot.fallbackTerminalId ?? agent?.terminalId ?? null;
  const fallbackNotice =
    isFallbackMode && conv.snapshot.fallbackReason !== null
      ? formatFallbackReasonLabel(locale, conv.snapshot.fallbackReason)
      : null;

  if ((manualTerminalMode || isFallbackMode) && fallbackTerminalId !== null) {
    return (
      <TerminalScreenView
        locale={locale}
        apiBundle={apiBundle}
        {...(props.terminalScreenStreamAdapter !== undefined
          ? { terminalScreenStreamAdapter: props.terminalScreenStreamAdapter }
          : {})}
        terminalId={fallbackTerminalId}
        titleText={t(locale, "board.agent_name", {
          name: agent !== null ? formatAgentDisplayName(locale, agent) : t(locale, "board.agent_exited_fallback_name"),
        })}
        noticeBanner={fallbackNotice}
        exited={agent === null}
        embedded
        onUnauthorized={props.onUnauthorized}
        onVersionMismatch={props.onVersionMismatch}
      />
    );
  }
  return (
    <ConversationMessageList
      key={conv.viewingSessionId ?? "current"}
      locale={locale}
      apiBundle={apiBundle}
      agentId={agentId}
      snapshot={conv.snapshot}
      forceScrollBottomNonce={props.scrollNonce}
      onLoadOlder={conv.loadOlder}
      onOpenSession={props.onSelectSession}
      onOpenTerminalFallback={props.onOpenTerminal}
      onQuote={props.onQuote}
      onUnauthorized={props.onUnauthorized}
      onVersionMismatch={props.onVersionMismatch}
    />
  );
}

function useSessionSwitch(
  onSelect: (sessionId: ConversationSessionId | null) => void,
): { readonly sessionSwitchBus: EventTarget; readonly selectSession: typeof onSelect } {
  const [sessionSwitchBus] = useState<EventTarget>(() => new EventTarget());
  const selectSession = useCallback(
    (sessionId: ConversationSessionId | null): void => {
      sessionSwitchBus.dispatchEvent(new Event("switch"));
      onSelect(sessionId);
    },
    [sessionSwitchBus, onSelect],
  );
  return { sessionSwitchBus, selectSession };
}

function ConversationPanels(props: {
  readonly viewProps: ConversationViewProps;
  readonly conv: ReturnType<typeof useConversation>;
  readonly selectSession: ReturnType<typeof useConversation>["selectSession"];
  readonly manualTerminalMode: boolean;
  readonly scrollNonce: number;
  readonly onOpenTerminal: () => void;
  readonly onBackToCurrent: () => void;
  readonly onQuote: (quote: ComposerQuote) => void;
}): ReactElement {
  const { viewProps, conv } = props;
  const { locale, apiBundle, agentId, agent, onUnauthorized, onVersionMismatch } = viewProps;
  return (
    <>
      {conv.sessionsOpen ? (
        <SessionSelector
          locale={locale}
          sessions={conv.sessions}
          activeSessionId={conv.viewingSessionId ?? conv.snapshot.sessionId}
          loading={conv.sessionsLoading}
          errorCode={conv.sessionsError}
          onSelectSession={props.selectSession}
        />
      ) : null}
      <ConversationStatusBanners
        locale={locale}
        agentExited={agent === null}
        viewingPrevious={conv.viewingSessionId !== null}
        errorCode={conv.snapshot.errorCode}
        onBackToCurrent={props.onBackToCurrent}
      />
      <ConversationStageBody
        locale={locale}
        apiBundle={apiBundle}
        terminalScreenStreamAdapter={viewProps.terminalScreenStreamAdapter}
        agentId={agentId}
        agent={agent}
        conv={conv}
        onSelectSession={props.selectSession}
        manualTerminalMode={props.manualTerminalMode}
        scrollNonce={props.scrollNonce}
        onOpenTerminal={props.onOpenTerminal}
        onQuote={props.onQuote}
        onUnauthorized={onUnauthorized}
        onVersionMismatch={onVersionMismatch}
      />
      <ConversationQuestions
        locale={locale}
        agentId={agentId}
        machineCode={agent?.machineCode ?? extractMachineCode(agentId)}
        controller={viewProps.questionsController}
        referenceNowMs={viewProps.referenceNowMs}
      />
    </>
  );
}

function useAgentQuoteHandlers(
  agentId: AgentId,
  quotesController: QuoteDraftsController,
) {
  const { addQuote, removeQuote, markQuotesSent } = quotesController;
  const quotes = quotesController.getQuotes(agentId);
  const onQuote = useCallback(
    (quote: ComposerQuote): void => { addQuote(agentId, quote); },
    [addQuote, agentId],
  );
  const onRemoveQuote = useCallback(
    (index: number): void => { removeQuote(agentId, index); },
    [agentId, removeQuote],
  );
  const onQuotesSent = useCallback(
    (sentQuotes: readonly ComposerQuote[]): void => { markQuotesSent(agentId, sentQuotes); },
    [agentId, markQuotesSent],
  );
  return { quotes, onQuote, onRemoveQuote, onQuotesSent };
}

export function ConversationView(props: ConversationViewProps): ReactElement {
  const { locale, apiBundle, agentId, agent, onUnauthorized, onVersionMismatch } = props;
  const [manualTerminalMode, setManualTerminalMode] = useState<boolean>(false);
  const [scrollNonce, setScrollNonce] = useState<number>(0);
  const conv = useConversation({
    agentId, apiBundle, conversationStreamAdapter: props.conversationStreamAdapter,
    onUnauthorized, onVersionMismatch,
  });
  const { sessionSwitchBus, selectSession } = useSessionSwitch(conv.selectSession);
  const quoteHandlers = useAgentQuoteHandlers(agentId, props.quotesController);
  const openTerminal = (): void => { setManualTerminalMode(true); };
  const backToCurrent = (): void => { selectSession(null); };
  const viewingPrevious = conv.viewingSessionId !== null;
  const queuedItems = viewingPrevious ? [] : selectQueuedTrayItems(conv.snapshot);

  const pinOpts = props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {};
  const renameOpts = props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {};

  return (
    <section className="conversation-view" data-testid="conversation-view">
      <ConversationHeaderBar
        locale={locale} apiBundle={apiBundle} agent={agent}
        isDisconnected={props.isDisconnected === true}
        sessionSwitchBus={sessionSwitchBus}
        manualTerminalMode={manualTerminalMode}
        onToggleSessions={conv.toggleSessions}
        onToggleTerminalMode={() => { setManualTerminalMode((prev) => !prev); }}
        {...pinOpts} {...renameOpts}
        onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
      />
      <ConversationPanels
        viewProps={props} conv={conv} selectSession={selectSession}
        manualTerminalMode={manualTerminalMode} scrollNonce={scrollNonce}
        onOpenTerminal={openTerminal} onBackToCurrent={backToCurrent}
        onQuote={quoteHandlers.onQuote}
      />
      <MessageComposer
        locale={locale} apiBundle={apiBundle} ownerSendClient={props.ownerSendClient}
        agent={agent} viewingPreviousSession={viewingPrevious}
        queuedItems={queuedItems}
        quotes={quoteHandlers.quotes} onRemoveQuote={quoteHandlers.onRemoveQuote}
        onQuotesSent={quoteHandlers.onQuotesSent}
        onBackToCurrentSession={backToCurrent} onOpenTerminalFallback={openTerminal}
        onMessageSent={(output, sentText) => {
          conv.recordSentMessage(output, sentText);
          setScrollNonce((n) => n + 1);
        }}
        onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
      />
    </section>
  );
}
