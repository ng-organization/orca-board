import {
  extractMachineCode,
  type AgentId,
  type AgentSummary,
  type ConversationSessionId,
  type TerminalId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useCallback, useState, type ReactElement } from "react";
import {
  formatAgentDisplayName,
  formatBoardApiError,
  formatFallbackReasonLabel,
} from "../../agents/state/labels.ts";
import { ConversationQuestions } from "../../questions/ConversationQuestions.tsx";
import type { QuestionsController } from "../../questions/use-questions.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { TerminalScreenView } from "../../terminals/screen/TerminalScreenView.tsx";
import type { ComposerQuote, QuoteDraftsController } from "../composer/composer-quote-format.ts";
import { MessageComposer } from "../composer/MessageComposer.tsx";
import type { OwnerSendClient } from "../composer/owner-send-client.ts";
import { ConversationHeaderBar } from "../header/ConversationHeaderBar.tsx";
import { selectQueuedTrayItems } from "../session/conversation-queue-view.ts";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";
import { SessionSelector } from "../session/SessionSelector.tsx";
import { useConversation } from "../session/use-conversation.ts";
import { ConversationMessageList } from "./ConversationMessageList.tsx";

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
        <div
          data-testid="previous-session-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-solid border-border-subtle bg-accent-bg px-3 py-2 text-caption text-accent"
        >
          <span>{t(props.locale, "conversation.viewing_previous_banner")}</span>
          <button
            type="button"
            data-testid="back-to-current-session-button"
            onClick={props.onBackToCurrent}
            className="cursor-pointer appearance-none rounded-md border border-solid border-border-subtle bg-bg-raised px-2 py-1 font-sans text-caption font-medium whitespace-nowrap text-text-primary hover:border-border-strong hover:bg-bg-raised-hover"
          >
            {t(props.locale, "conversation.back_to_current_session")}
          </button>
        </div>
      ) : null}
      {props.agentExited ? (
        <div
          role="status"
          data-testid="agent-exited-notice"
          className="shrink-0 border-b border-solid border-border-subtle bg-status-waiting-bg px-3 py-2 text-caption text-status-waiting-fg"
        >
          {t(props.locale, "conversation.agent_exited_notice")}
        </div>
      ) : null}
      {props.errorCode !== null ? (
        <div data-testid="conversation-error" role="alert" className="shrink-0 border-b border-solid border-border-subtle bg-danger-bg px-3 py-2 text-caption text-danger-fg">
          {formatBoardApiError(props.locale, props.errorCode)}
        </div>
      ) : null}
    </>
  );
}

function ConversationStageBody(props: {
  readonly viewProps: ConversationViewProps;
  readonly conv: ReturnType<typeof useConversation>;
  readonly selectSession: ReturnType<typeof useConversation>["selectSession"];
  readonly manualTerminalMode: boolean;
  readonly scrollNonce: number;
  readonly onOpenTerminal: () => void;
  readonly onQuote: (quote: ComposerQuote) => void;
}): ReactElement {
  const { viewProps, conv, manualTerminalMode } = props;
  const { locale, apiBundle, agentId, agent, onUnauthorized, onVersionMismatch } = viewProps;
  const isFallbackMode = conv.snapshot.mode === "terminal_fallback";
  const fallbackTerminalId = conv.snapshot.fallbackTerminalId ?? agent?.terminalId ?? null;

  if ((manualTerminalMode || isFallbackMode) && fallbackTerminalId !== null) {
    const fallbackNotice =
      isFallbackMode && conv.snapshot.fallbackReason !== null
        ? formatFallbackReasonLabel(locale, conv.snapshot.fallbackReason)
        : null;
    const titleName =
      agent !== null ? formatAgentDisplayName(locale, agent) : t(locale, "board.agent_exited_fallback_name");
    return (
      <TerminalScreenView
        locale={locale}
        apiBundle={apiBundle}
        {...(viewProps.terminalScreenStreamAdapter !== undefined
          ? { terminalScreenStreamAdapter: viewProps.terminalScreenStreamAdapter }
          : {})}
        terminalId={fallbackTerminalId}
        titleText={t(locale, "board.agent_name", { name: titleName })}
        noticeBanner={fallbackNotice}
        exited={agent === null}
        embedded
        onUnauthorized={onUnauthorized}
        onVersionMismatch={onVersionMismatch}
      />
    );
  }
  return (
    <ConversationMessageList
      key={conv.viewingSessionId ?? "current"}
      locale={locale}
      apiBundle={apiBundle}
      agentId={agentId}
      agent={agent}
      viewingPreviousSession={conv.viewingSessionId !== null}
      referenceNowMs={viewProps.referenceNowMs}
      snapshot={conv.snapshot}
      forceScrollBottomNonce={props.scrollNonce}
      onLoadOlder={conv.loadOlder}
      onOpenSession={props.selectSession}
      onOpenTerminalFallback={props.onOpenTerminal}
      onQuote={props.onQuote}
      onUnauthorized={onUnauthorized}
      onVersionMismatch={onVersionMismatch}
    />
  );
}

function useSessionSwitch(onSelect: (sessionId: ConversationSessionId | null) => void) {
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

function useAgentQuoteHandlers(agentId: AgentId, quotesController: QuoteDraftsController) {
  const { addQuote, removeQuote, markQuotesSent } = quotesController;
  const quotes = quotesController.getQuotes(agentId);
  const onQuote = useCallback((quote: ComposerQuote): void => { addQuote(agentId, quote); }, [addQuote, agentId]);
  const onRemoveQuote = useCallback((index: number): void => { removeQuote(agentId, index); }, [agentId, removeQuote]);
  const onQuotesSent = useCallback(
    (sentQuotes: readonly ComposerQuote[]): void => { markQuotesSent(agentId, sentQuotes); },
    [agentId, markQuotesSent],
  );
  return { quotes, onQuote, onRemoveQuote, onQuotesSent };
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
  return (
    <>
      {conv.sessionsOpen ? (
        <SessionSelector
          locale={viewProps.locale}
          sessions={conv.sessions}
          activeSessionId={conv.viewingSessionId ?? conv.snapshot.sessionId}
          loading={conv.sessionsLoading}
          errorCode={conv.sessionsError}
          onSelectSession={props.selectSession}
        />
      ) : null}
      <ConversationStatusBanners
        locale={viewProps.locale}
        agentExited={viewProps.agent === null}
        viewingPrevious={conv.viewingSessionId !== null}
        errorCode={conv.snapshot.errorCode}
        onBackToCurrent={props.onBackToCurrent}
      />
      <ConversationStageBody
        viewProps={viewProps}
        conv={conv}
        selectSession={props.selectSession}
        manualTerminalMode={props.manualTerminalMode}
        scrollNonce={props.scrollNonce}
        onOpenTerminal={props.onOpenTerminal}
        onQuote={props.onQuote}
      />
      <ConversationQuestions
        locale={viewProps.locale}
        agentId={viewProps.agentId}
        machineCode={viewProps.agent?.machineCode ?? extractMachineCode(viewProps.agentId)}
        controller={viewProps.questionsController}
        referenceNowMs={viewProps.referenceNowMs}
      />
    </>
  );
}

function ConversationComposerDock(props: {
  readonly viewProps: ConversationViewProps;
  readonly conv: ReturnType<typeof useConversation>;
  readonly quotes: ReturnType<typeof useAgentQuoteHandlers>;
  readonly onBackToCurrent: () => void;
  readonly onOpenTerminal: () => void;
  readonly onBumpScroll: () => void;
}): ReactElement {
  const { viewProps, conv, quotes } = props;
  const viewingPrevious = conv.viewingSessionId !== null;
  return (
    <MessageComposer
      locale={viewProps.locale}
      apiBundle={viewProps.apiBundle}
      ownerSendClient={viewProps.ownerSendClient}
      agent={viewProps.agent}
      viewingPreviousSession={viewingPrevious}
      queuedItems={viewingPrevious ? [] : selectQueuedTrayItems(conv.snapshot)}
      quotes={quotes.quotes}
      onRemoveQuote={quotes.onRemoveQuote}
      onQuotesSent={quotes.onQuotesSent}
      onBackToCurrentSession={props.onBackToCurrent}
      onOpenTerminalFallback={props.onOpenTerminal}
      onMessageSent={(output, sentText) => {
        conv.recordSentMessage(output, sentText);
        props.onBumpScroll();
      }}
      onUnauthorized={viewProps.onUnauthorized}
      onVersionMismatch={viewProps.onVersionMismatch}
    />
  );
}

export function ConversationView(props: ConversationViewProps): ReactElement {
  const { locale, apiBundle, agentId, agent, onUnauthorized, onVersionMismatch } = props;
  const [manualTerminalMode, setManualTerminalMode] = useState<boolean>(false);
  const [scrollNonce, setScrollNonce] = useState<number>(0);
  const conv = useConversation({
    agentId, apiBundle, conversationStreamAdapter: props.conversationStreamAdapter, onUnauthorized, onVersionMismatch,
  });
  const { sessionSwitchBus, selectSession } = useSessionSwitch(conv.selectSession);
  const quotes = useAgentQuoteHandlers(agentId, props.quotesController);
  const openTerminal = (): void => { setManualTerminalMode(true); };
  const backToCurrent = (): void => { selectSession(null); };

  return (
    <section className="conversation-view" data-testid="conversation-view">
      <ConversationHeaderBar
        locale={locale} apiBundle={apiBundle} agent={agent} isDisconnected={props.isDisconnected === true}
        sessionSwitchBus={sessionSwitchBus} manualTerminalMode={manualTerminalMode}
        onToggleSessions={conv.toggleSessions} onToggleTerminalMode={() => { setManualTerminalMode((prev) => !prev); }}
        {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
        {...(props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {})}
        onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
      />
      <ConversationPanels
        viewProps={props} conv={conv} selectSession={selectSession} manualTerminalMode={manualTerminalMode}
        scrollNonce={scrollNonce} onOpenTerminal={openTerminal} onBackToCurrent={backToCurrent} onQuote={quotes.onQuote}
      />
      <ConversationComposerDock
        viewProps={props} conv={conv} quotes={quotes} onBackToCurrent={backToCurrent}
        onOpenTerminal={openTerminal} onBumpScroll={() => { setScrollNonce((n) => n + 1); }}
      />
    </section>
  );
}
