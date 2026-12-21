import {
  extractMachineCode, isAgentMachineReachable,
  type AgentId, type AgentSummary, type ConversationSessionId, type ConversationSessionSummary, type TerminalId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { formatAgentDisplayName, formatBoardApiError, formatFallbackReasonLabel } from "../../agents/state/labels.ts";
import { ApprovalDockPanel } from "../../questions/ApprovalDockPanel.tsx";
import { AskUserDockPanel } from "../../questions/AskUserDockPanel.tsx";
import { ConversationQuestions } from "../../questions/ConversationQuestions.tsx";
import { selectEarliestPendingDockQuestion, selectEarliestPendingLoginQuestion, type ApprovalDecisionRecord } from "../../questions/question-store.ts";
import type { QuestionsController } from "../../questions/use-questions.ts";
import type { BoardApiClientBundle, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { useForegroundNetworkErrorQuiet } from "../../shared/api/foreground-wake.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { TerminalScreenView } from "../../terminals/screen/TerminalScreenView.tsx";
import type { ComposerQuote, QuoteDraftsController } from "../composer/composer-quote-format.ts";
import { MessageComposer } from "../composer/MessageComposer.tsx";
import { useComposerDraft } from "../composer/use-composer.ts";
import { ConversationHeaderBar } from "../header/ConversationHeaderBar.tsx";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";
import { SessionSelector, formatSessionStartedAt } from "../session/SessionSelector.tsx";
import { useAgentQuota } from "../session/use-agent-quota.ts";
import { useConversation } from "../session/use-conversation.ts";
import { ConversationMessageList } from "./ConversationMessageList.tsx";

export interface ConversationViewProps {
  readonly locale: Locale; readonly apiBundle: BoardApiClientBundle;
  readonly conversationStreamAdapter: ConversationStreamAdapter; readonly terminalScreenStreamAdapter?: TerminalScreenStreamAdapter;
  readonly questionsController: QuestionsController; readonly quotesController: QuoteDraftsController;
  readonly referenceNowMs: number; readonly agentId: AgentId; readonly agent: AgentSummary | null;
  readonly projectName?: string | null | undefined; readonly isDisconnected?: boolean | undefined;
  readonly isForegroundQuiet?: boolean | undefined; readonly alertsNode?: ReactElement | null | undefined;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onComposerDraftChange?: ((hasDraft: boolean) => void) | undefined;
  readonly onBack: () => void; readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
}

function ConversationStatusBanners(props: {
  readonly locale: Locale;
  readonly agentExited: boolean;
  readonly viewingPrevious: boolean;
  readonly viewedSession: ConversationSessionSummary | null;
  readonly errorCode: ReturnType<typeof useConversation>["snapshot"]["errorCode"];
  readonly errorDetail: InternalErrorDetail | null;
}): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const startedAtText = props.viewedSession !== null ? formatSessionStartedAt(props.locale, props.viewedSession.startedAt) : null;
  const previousLabel = startedAtText !== null
    ? t(props.locale, "conversation.previous_session_history_banner", { time: startedAtText })
    : t(props.locale, "conversation.viewing_previous_banner");
  return (
    <>
      {props.viewingPrevious ? (
        <div role="status" data-testid="previous-session-banner" className="flex shrink-0 items-center justify-center gap-1.5 border-b border-solid border-border-subtle bg-bg-subtle px-3 py-1.5 text-caption leading-tight text-text-muted">
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0">
            <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.9" />
            <polyline points="12 7 12 12 15.5 14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>{previousLabel}</span>
        </div>
      ) : null}
      {props.agentExited ? (
        <div role="status" data-testid="agent-exited-notice" className="shrink-0 border-b border-solid border-border-subtle bg-status-waiting-bg px-3 py-2 text-caption text-status-waiting-fg">
          {t(props.locale, "conversation.agent_exited_notice")}
        </div>
      ) : null}
      {props.errorCode !== null ? (
        props.errorCode === "INTERNAL_ERROR" && props.errorDetail !== null ? (
          <DetailedErrorAlert locale={props.locale} detail={props.errorDetail} variant="banner" testId="conversation-error" />
        ) : (
          <div data-testid="conversation-error" role="alert" className="shrink-0 border-b border-solid border-border-subtle bg-danger-bg px-3 py-2 text-caption text-danger-fg">
            {formatBoardApiError(props.locale, props.errorCode, { suppressTailscaleHint })}
          </div>
        )
      ) : null}
    </>
  );
}

interface StagePanelProps {
  readonly viewProps: ConversationViewProps;
  readonly conv: ReturnType<typeof useConversation>;
  readonly stage: StageLayoutState;
  readonly selectSession: ReturnType<typeof useConversation>["selectSession"];
  readonly scrollNonce: number;
  readonly onOpenTerminal: () => void;
  readonly onQuote: (quote: ComposerQuote) => void;
}

function ConversationStageBody(props: StagePanelProps): ReactElement {
  const { viewProps, conv, stage } = props;
  const { locale, apiBundle, agentId, agent, onUnauthorized, onVersionMismatch } = viewProps;
  const isFallbackMode = conv.snapshot.mode === "terminal_fallback";

  if ((stage.showManualTerminal || isFallbackMode) && stage.fallbackTerminalId !== null) {
    const fallbackNotice = !stage.showManualTerminal && isFallbackMode && conv.snapshot.fallbackReason !== null
      ? formatFallbackReasonLabel(locale, conv.snapshot.fallbackReason) : null;
    const titleName = agent !== null ? formatAgentDisplayName(locale, agent) : t(locale, "board.agent_exited_fallback_name");
    return (
      <TerminalScreenView
        locale={locale} apiBundle={apiBundle}
        {...(viewProps.terminalScreenStreamAdapter !== undefined ? { terminalScreenStreamAdapter: viewProps.terminalScreenStreamAdapter } : {})}
        terminalId={stage.fallbackTerminalId} titleText={t(locale, "board.agent_name", { name: titleName })}
        noticeBanner={fallbackNotice} exited={agent === null} embedded bottomSafeArea={stage.showManualTerminal}
        onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
      />
    );
  }
  const viewingPrevious = conv.viewingSessionId !== null;
  const decisionRecords = viewingPrevious
    ? EMPTY_DECISION_RECORDS : (viewProps.questionsController.snapshot.decisionsByAgent[agentId] ?? EMPTY_DECISION_RECORDS);
  return (
    <ConversationMessageList
      key={conv.viewingSessionId ?? "current"} locale={locale} apiBundle={apiBundle}
      agentId={agentId} agent={agent} viewingPreviousSession={viewingPrevious}
      referenceNowMs={viewProps.referenceNowMs} snapshot={conv.snapshot} decisionRecords={decisionRecords}
      forceScrollBottomNonce={props.scrollNonce} onLoadOlder={conv.loadOlder} onOpenSession={props.selectSession}
      onOpenTerminalFallback={props.onOpenTerminal} onQuote={props.onQuote} onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
    />
  );
}

function useSessionSwitch(onSelect: (sessionId: ConversationSessionId | null) => void) {
  const [sessionSwitchBus] = useState<EventTarget>(() => new EventTarget());
  const selectSession = useCallback((sessionId: ConversationSessionId | null): void => {
    sessionSwitchBus.dispatchEvent(new Event("switch"));
    onSelect(sessionId);
  }, [sessionSwitchBus, onSelect]);
  return { sessionSwitchBus, selectSession };
}

function useAgentQuoteHandlers(agentId: AgentId, quotesController: QuoteDraftsController) {
  const { addQuote, removeQuote, markQuotesSent } = quotesController;
  const quotes = quotesController.getQuotes(agentId);
  const onQuote = useCallback((quote: ComposerQuote): void => { addQuote(agentId, quote); }, [addQuote, agentId]);
  const onRemoveQuote = useCallback((index: number): void => { removeQuote(agentId, index); }, [agentId, removeQuote]);
  const onQuotesSent = useCallback((sentQuotes: readonly ComposerQuote[]): void => { markQuotesSent(agentId, sentQuotes); }, [agentId, markQuotesSent]);
  return { quotes, onQuote, onRemoveQuote, onQuotesSent };
}

const EMPTY_DECISION_RECORDS: readonly ApprovalDecisionRecord[] = [];

function useStageLayoutState(agent: AgentSummary | null, conv: ReturnType<typeof useConversation>, manualTerminalMode: boolean) {
  const [lastTerminalId, setLastTerminalId] = useState<TerminalId | null>(agent?.terminalId ?? null);
  if (agent !== null && agent.terminalId !== lastTerminalId) setLastTerminalId(agent.terminalId);
  const fallbackTerminalId = conv.snapshot.fallbackTerminalId ?? agent?.terminalId ?? lastTerminalId;
  const showManualTerminal = manualTerminalMode && fallbackTerminalId !== null;
  const showSessionsList = !showManualTerminal && conv.sessionsOpen;
  const isShowingTerminal = !showSessionsList && (showManualTerminal || conv.snapshot.mode === "terminal_fallback") && fallbackTerminalId !== null;
  const viewedSession = conv.viewingSessionId !== null ? (conv.sessions.find((s) => s.sessionId === conv.viewingSessionId) ?? null) : null;
  return { fallbackTerminalId, showManualTerminal, showSessionsList, isShowingTerminal, hideBottomDock: showManualTerminal || showSessionsList, viewedSession };
}

type StageLayoutState = ReturnType<typeof useStageLayoutState>;

function ConversationPanels(props: StagePanelProps): ReactElement {
  const { viewProps, conv, stage } = props;
  const isNetworkQuiet = useForegroundNetworkErrorQuiet(conv.snapshot.errorCode === "NETWORK_ERROR", viewProps.isForegroundQuiet === true);
  if (stage.showSessionsList) {
    return (
      <SessionSelector
        locale={viewProps.locale} sessions={conv.sessions} activeSessionId={conv.viewingSessionId ?? conv.snapshot.sessionId}
        loading={conv.sessionsLoading} errorCode={conv.sessionsError} errorDetail={conv.sessionsErrorDetail} onSelectSession={props.selectSession}
      />
    );
  }
  const visibleErrorCode = isNetworkQuiet && conv.snapshot.errorCode === "NETWORK_ERROR" ? null : conv.snapshot.errorCode;
  return (
    <>
      {stage.showManualTerminal ? null : (
        <ConversationStatusBanners
          locale={viewProps.locale} agentExited={viewProps.agent === null} viewingPrevious={conv.viewingSessionId !== null}
          viewedSession={stage.viewedSession} errorCode={visibleErrorCode} errorDetail={visibleErrorCode === null ? null : conv.snapshot.errorDetail}
        />
      )}
      <ConversationStageBody
        viewProps={viewProps} conv={conv} stage={stage} selectSession={props.selectSession}
        scrollNonce={props.scrollNonce} onOpenTerminal={props.onOpenTerminal} onQuote={props.onQuote}
      />
      {stage.showManualTerminal ? null : (
        <ConversationQuestions locale={viewProps.locale} agentId={viewProps.agentId} controller={viewProps.questionsController} isForegroundQuiet={viewProps.isForegroundQuiet} />
      )}
    </>
  );
}

function canRenderInteractiveQuestionDock(
  viewingPrevious: boolean,
  isTerminalScreen: boolean,
  agent: AgentSummary | null,
  hasLoginQuestion: boolean,
): boolean {
  if (viewingPrevious || isTerminalScreen || hasLoginQuestion) return false;
  if (agent === null || agent.status === "error" || !isAgentMachineReachable(agent)) return false;
  return !(agent.status === "waiting" && agent.waitingKind === "login");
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
  const composerDraft = useComposerDraft({
    apiBundle: viewProps.apiBundle, onUnauthorized: viewProps.onUnauthorized,
    onVersionMismatch: viewProps.onVersionMismatch, onComposerDraftChange: viewProps.onComposerDraftChange,
  });
  const viewingPrevious = conv.viewingSessionId !== null;
  const { snapshot, submitAnswer, clearPostDenyPrompt } = viewProps.questionsController;
  const machineCode = viewProps.agent?.machineCode ?? extractMachineCode(viewProps.agentId);
  const loginQuestion = selectEarliestPendingLoginQuestion(snapshot.questions, viewProps.agentId, machineCode);
  const activeQuestion = canRenderInteractiveQuestionDock(viewingPrevious, props.isTerminalScreen, viewProps.agent, loginQuestion !== null)
    ? selectEarliestPendingDockQuestion(snapshot.questions, viewProps.agentId) : null;

  if (activeQuestion?.kind === "approval" && activeQuestion.approval !== undefined) {
    return (
      <ApprovalDockPanel
        key={activeQuestion.id} locale={viewProps.locale} question={activeQuestion} detail={activeQuestion.approval}
        isSubmitting={snapshot.submittingIds.has(activeQuestion.id)} quotes={quotes.quotes} onRemoveQuote={quotes.onRemoveQuote}
        onSubmitAnswer={(questionId, answer) => { submitAnswer(questionId, answer, { sessionId: conv.snapshot.sessionId, afterBlockId: conv.snapshot.blocks.at(-1)?.id ?? null }); }}
        onOpenTerminal={props.onOpenTerminal}
      />
    );
  }
  if (activeQuestion?.kind === "ask_user" && activeQuestion.askUser !== undefined) {
    return (
      <AskUserDockPanel
        key={activeQuestion.id} locale={viewProps.locale} question={activeQuestion} detail={activeQuestion.askUser}
        isSubmitting={snapshot.submittingIds.has(activeQuestion.id)} quotes={quotes.quotes} onRemoveQuote={quotes.onRemoveQuote}
        onComposerDraftChange={composerDraft.setAskHasDraft}
        onSubmitAnswer={(questionId, answer) => { submitAnswer(questionId, answer); }} onOpenTerminal={props.onOpenTerminal}
      />
    );
  }

  return (
    <MessageComposer
      locale={viewProps.locale} apiBundle={viewProps.apiBundle} draft={composerDraft}
      agent={viewProps.agent} projectName={viewProps.projectName} viewingPreviousSession={viewingPrevious}
      isDisconnected={viewProps.isDisconnected === true} loginQuestion={loginQuestion}
      postDenyPrompt={!viewingPrevious && snapshot.postDenyByAgent[viewProps.agentId] !== undefined}
      sessionSwitchBus={props.sessionSwitchBus} quotes={quotes.quotes} onRemoveQuote={quotes.onRemoveQuote} onQuotesSent={quotes.onQuotesSent}
      onBackToCurrentSession={props.onBackToCurrent} onOpenTerminalFallback={props.onOpenTerminal}
      onMessageSent={(output, sentText) => { clearPostDenyPrompt(viewProps.agentId); conv.recordSentMessage(output, sentText); props.onBumpScroll(); }}
      onUnauthorized={viewProps.onUnauthorized} onVersionMismatch={viewProps.onVersionMismatch}
    />
  );
}

export function ConversationView(props: ConversationViewProps): ReactElement {
  const { locale, apiBundle, agentId, agent, onUnauthorized, onVersionMismatch } = props;
  const [manualTerminalMode, setManualTerminalMode] = useState<boolean>(false);
  const [scrollNonce, setScrollNonce] = useState<number>(0);
  const [quotaDetailsOpenNonce, setQuotaDetailsOpenNonce] = useState<number>(0);
  const conv = useConversation({ agentId, apiBundle, conversationStreamAdapter: props.conversationStreamAdapter, onUnauthorized, onVersionMismatch });
  const { sessionSwitchBus, selectSession } = useSessionSwitch(conv.selectSession);
  const quotes = useAgentQuoteHandlers(agentId, props.quotesController);
  const stage = useStageLayoutState(agent, conv, manualTerminalMode);
  const isMainConversation = !stage.showManualTerminal && !stage.showSessionsList && conv.viewingSessionId === null;
  const agentQuota = useAgentQuota({
    agentId: agent !== null ? agentId : null, modelId: conv.snapshot.telemetry?.modelId ?? null,
    enabled: isMainConversation && agent !== null, telemetryRefreshKey: conv.snapshot.telemetryVersion,
    detailsOpenNonce: quotaDetailsOpenNonce, apiBundle, onUnauthorized, onVersionMismatch,
  });
  const { clearPostDenyPrompt } = props.questionsController;
  const decisionCount = props.questionsController.snapshot.decisionsByAgent[agentId]?.length ?? 0;

  useEffect(() => () => { clearPostDenyPrompt(agentId); }, [agentId, clearPostDenyPrompt]);

  const openTerminal = (): void => { conv.closeSessions(); setManualTerminalMode(true); };
  const closeSessionsToChat = (): void => {
    if (conv.viewingSessionId !== null) selectSession(null);
    else conv.closeSessions();
  };

  return (
    <section className={stage.isShowingTerminal ? "conversation-view conversation-view--terminal" : "conversation-view"} data-testid="conversation-view">
      <ConversationHeaderBar
        locale={locale} agent={agent} telemetry={conv.snapshot.telemetry} quota={agentQuota}
        referenceNowMs={props.referenceNowMs} isDisconnected={props.isDisconnected === true}
        manualTerminalMode={stage.showManualTerminal} sessionsOpen={stage.showSessionsList}
        viewingPreviousSession={conv.viewingSessionId !== null ? { order: stage.viewedSession?.order ?? null } : null}
        onToggleSessions={conv.toggleSessions} onCloseSessions={closeSessionsToChat}
        onToggleTerminalMode={() => { setManualTerminalMode((prev) => !prev); }} onBackFromPreviousSession={conv.openSessions}
        onQuotaDetailsOpen={() => { setQuotaDetailsOpenNonce((n) => n + 1); }}
        {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
        {...(props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {})}
      />
      {props.alertsNode ?? null}
      <ConversationPanels viewProps={props} conv={conv} stage={stage} selectSession={selectSession} scrollNonce={scrollNonce + decisionCount} onOpenTerminal={openTerminal} onQuote={quotes.onQuote} />
      <div hidden={stage.hideBottomDock} className={stage.hideBottomDock ? "hidden" : "flex min-h-0 flex-col"}>
        <ConversationComposerDock
          viewProps={props} conv={conv} isTerminalScreen={stage.isShowingTerminal} sessionSwitchBus={sessionSwitchBus}
          quotes={quotes} onBackToCurrent={() => { selectSession(null); }} onOpenTerminal={openTerminal}
          onBumpScroll={() => { setScrollNonce((n) => n + 1); }}
        />
      </div>
    </section>
  );
}
