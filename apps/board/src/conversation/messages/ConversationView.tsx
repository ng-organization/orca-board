import {
  extractMachineCode,
  type AgentId,
  type AgentSummary,
  type ConversationSessionId,
  type ConversationSessionSummary,
  type TerminalId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import {
  formatAgentDisplayName,
  formatBoardApiError,
  formatFallbackReasonLabel,
} from "../../agents/state/labels.ts";
import { ApprovalDockPanel } from "../../questions/ApprovalDockPanel.tsx";
import { ConversationQuestions } from "../../questions/ConversationQuestions.tsx";
import {
  selectEarliestPendingApproval,
  type ApprovalDecisionRecord,
} from "../../questions/question-store.ts";
import type { QuestionsController } from "../../questions/use-questions.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { TerminalScreenView } from "../../terminals/screen/TerminalScreenView.tsx";
import type { ComposerQuote, QuoteDraftsController } from "../composer/composer-quote-format.ts";
import { MessageComposer } from "../composer/MessageComposer.tsx";
import type { OwnerSendClient } from "../composer/owner-send-client.ts";
import { ConversationHeaderBar } from "../header/ConversationHeaderBar.tsx";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";
import { SessionSelector, formatSessionStartedAt } from "../session/SessionSelector.tsx";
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
  readonly isDisconnected?: boolean | undefined;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onBack: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function PreviousSessionHistoryBanner(props: {
  readonly locale: Locale;
  readonly viewedSession: ConversationSessionSummary | null;
}): ReactElement {
  const { locale, viewedSession } = props;
  const startedAtText = viewedSession !== null ? formatSessionStartedAt(locale, viewedSession.startedAt) : null;
  const label = startedAtText !== null
    ? t(locale, "conversation.previous_session_history_banner", { time: startedAtText })
    : t(locale, "conversation.viewing_previous_banner");

  return (
    <div
      role="status"
      data-testid="previous-session-banner"
      className="flex shrink-0 items-center justify-center gap-1.5 border-b border-solid border-border-subtle bg-bg-subtle px-3 py-1.5 text-caption leading-tight text-text-muted"
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.9" />
        <polyline points="12 7 12 12 15.5 14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>{label}</span>
    </div>
  );
}

const EMPTY_DECISION_RECORDS: readonly ApprovalDecisionRecord[] = [];

function ConversationStatusBanners(props: {
  readonly locale: Locale;
  readonly agentExited: boolean;
  readonly viewingPrevious: boolean;
  readonly viewedSession: ConversationSessionSummary | null;
  readonly errorCode: ReturnType<typeof useConversation>["snapshot"]["errorCode"];
}): ReactElement {
  return (
    <>
      {props.viewingPrevious ? <PreviousSessionHistoryBanner locale={props.locale} viewedSession={props.viewedSession} /> : null}
      {props.agentExited ? (
        <div role="status" data-testid="agent-exited-notice" className="shrink-0 border-b border-solid border-border-subtle bg-status-waiting-bg px-3 py-2 text-caption text-status-waiting-fg">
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
  readonly showManualTerminal: boolean;
  readonly fallbackTerminalId: TerminalId | null;
  readonly scrollNonce: number;
  readonly onOpenTerminal: () => void;
  readonly onQuote: (quote: ComposerQuote) => void;
}): ReactElement {
  const { viewProps, conv, showManualTerminal, fallbackTerminalId } = props;
  const { locale, apiBundle, agentId, agent, onUnauthorized, onVersionMismatch } = viewProps;
  const isFallbackMode = conv.snapshot.mode === "terminal_fallback";

  if ((showManualTerminal || isFallbackMode) && fallbackTerminalId !== null) {
    const fallbackNotice =
      !showManualTerminal && isFallbackMode && conv.snapshot.fallbackReason !== null
        ? formatFallbackReasonLabel(locale, conv.snapshot.fallbackReason)
        : null;
    const titleName = agent !== null ? formatAgentDisplayName(locale, agent) : t(locale, "board.agent_exited_fallback_name");
    return (
      <TerminalScreenView
        locale={locale} apiBundle={apiBundle}
        {...(viewProps.terminalScreenStreamAdapter !== undefined ? { terminalScreenStreamAdapter: viewProps.terminalScreenStreamAdapter } : {})}
        terminalId={fallbackTerminalId} titleText={t(locale, "board.agent_name", { name: titleName })}
        noticeBanner={fallbackNotice} exited={agent === null}
        embedded bottomSafeArea={showManualTerminal}
        onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
      />
    );
  }
  const viewingPrevious = conv.viewingSessionId !== null;
  const decisionRecords = viewingPrevious
    ? EMPTY_DECISION_RECORDS
    : (viewProps.questionsController.snapshot.decisionsByAgent[agentId] ?? EMPTY_DECISION_RECORDS);
  return (
    <ConversationMessageList
      key={conv.viewingSessionId ?? "current"} locale={locale} apiBundle={apiBundle}
      agentId={agentId} agent={agent} viewingPreviousSession={viewingPrevious}
      referenceNowMs={viewProps.referenceNowMs} snapshot={conv.snapshot} decisionRecords={decisionRecords}
      forceScrollBottomNonce={props.scrollNonce} onLoadOlder={conv.loadOlder}
      onOpenSession={props.selectSession} onOpenTerminalFallback={props.onOpenTerminal}
      onQuote={props.onQuote} onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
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
  readonly showManualTerminal: boolean;
  readonly showSessionsList: boolean;
  readonly fallbackTerminalId: TerminalId | null;
  readonly viewedSession: ConversationSessionSummary | null;
  readonly scrollNonce: number;
  readonly onOpenTerminal: () => void;
  readonly onQuote: (quote: ComposerQuote) => void;
}): ReactElement {
  const { viewProps, conv, showManualTerminal, showSessionsList } = props;
  if (showSessionsList) {
    return (
      <SessionSelector
        locale={viewProps.locale} sessions={conv.sessions}
        activeSessionId={conv.viewingSessionId ?? conv.snapshot.sessionId}
        loading={conv.sessionsLoading} errorCode={conv.sessionsError} onSelectSession={props.selectSession}
      />
    );
  }
  return (
    <>
      {showManualTerminal ? null : (
        <ConversationStatusBanners
          locale={viewProps.locale} agentExited={viewProps.agent === null}
          viewingPrevious={conv.viewingSessionId !== null} viewedSession={props.viewedSession}
          errorCode={conv.snapshot.errorCode}
        />
      )}
      <ConversationStageBody
        viewProps={viewProps} conv={conv} selectSession={props.selectSession}
        showManualTerminal={showManualTerminal} fallbackTerminalId={props.fallbackTerminalId}
        scrollNonce={props.scrollNonce} onOpenTerminal={props.onOpenTerminal} onQuote={props.onQuote}
      />
      {showManualTerminal ? null : (
        <ConversationQuestions
          locale={viewProps.locale} agentId={viewProps.agentId}
          machineCode={viewProps.agent?.machineCode ?? extractMachineCode(viewProps.agentId)}
          controller={viewProps.questionsController} referenceNowMs={viewProps.referenceNowMs}
        />
      )}
    </>
  );
}

function ConversationComposerDock(props: {
  readonly viewProps: ConversationViewProps;
  readonly conv: ReturnType<typeof useConversation>;
  readonly isTerminalScreen: boolean;
  readonly sessionSwitchBus: EventTarget;
  readonly quotes: ReturnType<typeof useAgentQuoteHandlers>;
  readonly onBackToCurrent: () => void;
  readonly onOpenTerminal: () => void;
  readonly onBumpScroll: () => void;
}): ReactElement {
  const { viewProps, conv, quotes } = props;
  const viewingPrevious = conv.viewingSessionId !== null;
  const { snapshot, submitAnswer, clearPostDenyPrompt } = viewProps.questionsController;
  const activeApproval =
    !viewingPrevious && !props.isTerminalScreen ? selectEarliestPendingApproval(snapshot.questions, viewProps.agentId) : null;

  if (activeApproval !== null && activeApproval.approval !== undefined) {
    return (
      <ApprovalDockPanel
        locale={viewProps.locale} question={activeApproval} detail={activeApproval.approval}
        isSubmitting={snapshot.submittingIds.has(activeApproval.id)} quotes={quotes.quotes}
        onRemoveQuote={quotes.onRemoveQuote}
        onSubmitAnswer={(questionId, answer) => {
          submitAnswer(questionId, answer, {
            sessionId: conv.snapshot.sessionId,
            afterBlockId: conv.snapshot.blocks.at(-1)?.id ?? null,
          });
        }}
        onOpenTerminal={props.onOpenTerminal}
      />
    );
  }

  return (
    <MessageComposer
      locale={viewProps.locale} apiBundle={viewProps.apiBundle} ownerSendClient={viewProps.ownerSendClient}
      agent={viewProps.agent} viewingPreviousSession={viewingPrevious} isDisconnected={viewProps.isDisconnected === true}
      postDenyPrompt={!viewingPrevious && snapshot.postDenyByAgent[viewProps.agentId] !== undefined}
      sessionSwitchBus={props.sessionSwitchBus} quotes={quotes.quotes}
      onRemoveQuote={quotes.onRemoveQuote} onQuotesSent={quotes.onQuotesSent}
      onBackToCurrentSession={props.onBackToCurrent} onOpenTerminalFallback={props.onOpenTerminal}
      onMessageSent={(output, sentText) => {
        clearPostDenyPrompt(viewProps.agentId);
        conv.recordSentMessage(output, sentText);
        props.onBumpScroll();
      }}
      onUnauthorized={viewProps.onUnauthorized} onVersionMismatch={viewProps.onVersionMismatch}
    />
  );
}

export function ConversationView(props: ConversationViewProps): ReactElement {
  const { locale, apiBundle, agentId, agent, onUnauthorized, onVersionMismatch } = props;
  const [manualTerminalMode, setManualTerminalMode] = useState<boolean>(false);
  const [scrollNonce, setScrollNonce] = useState<number>(0);
  const [lastTerminalId, setLastTerminalId] = useState<TerminalId | null>(agent?.terminalId ?? null);
  if (agent !== null && agent.terminalId !== lastTerminalId) setLastTerminalId(agent.terminalId);

  const conv = useConversation({
    agentId, apiBundle, conversationStreamAdapter: props.conversationStreamAdapter, onUnauthorized, onVersionMismatch,
  });
  const { sessionSwitchBus, selectSession } = useSessionSwitch(conv.selectSession);
  const quotes = useAgentQuoteHandlers(agentId, props.quotesController);
  const fallbackTerminalId = conv.snapshot.fallbackTerminalId ?? agent?.terminalId ?? lastTerminalId;
  const showManualTerminal = manualTerminalMode && fallbackTerminalId !== null;
  const showSessionsList = !showManualTerminal && conv.sessionsOpen;
  const isShowingTerminal = !showSessionsList && (showManualTerminal || conv.snapshot.mode === "terminal_fallback") && fallbackTerminalId !== null;
  const hideBottomDock = showManualTerminal || showSessionsList;
  const viewedSession = conv.viewingSessionId !== null
    ? (conv.sessions.find((s) => s.sessionId === conv.viewingSessionId) ?? null)
    : null;
  const { clearPostDenyPrompt } = props.questionsController;
  const decisionCount = props.questionsController.snapshot.decisionsByAgent[agentId]?.length ?? 0;

  useEffect(() => {
    return () => { clearPostDenyPrompt(agentId); };
  }, [agentId, clearPostDenyPrompt]);

  const openTerminal = (): void => { conv.closeSessions(); setManualTerminalMode(true); };
  const closeSessionsToChat = (): void => {
    if (conv.viewingSessionId !== null) selectSession(null);
    else conv.closeSessions();
  };

  return (
    <section
      className={isShowingTerminal ? "conversation-view conversation-view--terminal" : "conversation-view"}
      data-testid="conversation-view"
    >
      <ConversationHeaderBar
        locale={locale} agent={agent} isDisconnected={props.isDisconnected === true}
        manualTerminalMode={showManualTerminal} sessionsOpen={showSessionsList}
        viewingPreviousSession={conv.viewingSessionId !== null ? { order: viewedSession?.order ?? null } : null}
        onToggleSessions={conv.toggleSessions}
        onCloseSessions={closeSessionsToChat}
        onToggleTerminalMode={() => { setManualTerminalMode((prev) => !prev); }}
        onBackFromPreviousSession={conv.openSessions}
        {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
        {...(props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {})}
      />
      {props.alertsNode ?? null}
      <ConversationPanels
        viewProps={props} conv={conv} selectSession={selectSession}
        showManualTerminal={showManualTerminal} showSessionsList={showSessionsList}
        fallbackTerminalId={fallbackTerminalId} viewedSession={viewedSession}
        scrollNonce={scrollNonce + decisionCount} onOpenTerminal={openTerminal} onQuote={quotes.onQuote}
      />
      <div hidden={hideBottomDock} className={hideBottomDock ? "hidden" : "contents"}>
        <ConversationComposerDock
          viewProps={props} conv={conv} isTerminalScreen={isShowingTerminal} sessionSwitchBus={sessionSwitchBus} quotes={quotes}
          onBackToCurrent={() => { selectSession(null); }} onOpenTerminal={openTerminal}
          onBumpScroll={() => { setScrollNonce((n) => n + 1); }}
        />
      </div>
    </section>
  );
}
