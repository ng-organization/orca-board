import {
  extractMachineCode,
  isAgentMachineReachable,
  type AgentId,
  type AgentSummary,
  type ConversationSessionId,
  type GetConversationOutput,
  type TerminalId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { formatAgentDisplayName, formatFallbackReasonLabel } from "../../agents/state/labels.ts";
import { questionFocus } from "../../alerts/question-focus.ts";
import { ApprovalDockPanel } from "../../questions/ApprovalDockPanel.tsx";
import { AskUserDockPanel } from "../../questions/AskUserDockPanel.tsx";
import { ConversationQuestions } from "../../questions/ConversationQuestions.tsx";
import { useDockCardSwapGuard } from "../../questions/dock-card-swap-guard.ts";
import { selectEarliestPendingDockQuestion, selectEarliestPendingLoginQuestion, type ApprovalDecisionRecord } from "../../questions/question-store.ts";
import type { QuestionsController } from "../../questions/use-questions.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { useForegroundNetworkErrorQuiet } from "../../shared/api/foreground-wake.ts";
import { discardHeldTerminalComposition } from "../../terminals/input/TerminalInputProxy.tsx";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { TerminalScreenView } from "../../terminals/screen/TerminalScreenView.tsx";
import { formatQuotedMessage, type ComposerQuote, type QuoteDraftsController } from "../composer/composer-quote-format.ts";
import { MessageComposer } from "../composer/MessageComposer.tsx";
import { useComposerDraft } from "../composer/use-composer.ts";
import { ConversationHeaderBar } from "../header/ConversationHeaderBar.tsx";
import type { ConversationPageCache } from "../session/conversation-page-cache.ts";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";
import { ConversationStatusBanners } from "../session/ConversationStatusBanners.tsx";
import { SessionSelector } from "../session/SessionSelector.tsx";
import type { ConversationViewMode } from "../session/conversation-store-state.ts";
import { useAgentQuota, type ScopedAgentQuotaFailure } from "../session/use-agent-quota.ts";
import { useConversation } from "../session/use-conversation.ts";
import { ConversationMessageList } from "./ConversationMessageList.tsx";

export interface ConversationViewProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly conversationStreamAdapter: ConversationStreamAdapter;
  readonly conversationCache?: ConversationPageCache | undefined;
  readonly terminalScreenStreamAdapter?: TerminalScreenStreamAdapter;
  readonly questionsController: QuestionsController;
  readonly quotesController: QuoteDraftsController;
  readonly referenceNowMs: number;
  readonly agentId: AgentId;
  readonly agent: AgentSummary | null;
  readonly projectName?: string | null | undefined;
  readonly isDisconnected?: boolean | undefined;
  readonly isForegroundQuiet?: boolean | undefined;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onComposerDraftChange?: ((hasDraft: boolean) => void) | undefined;
  readonly onBack: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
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
  if (stage.isShowingTerminal && stage.fallbackTerminalId !== null) {
    const fallbackNotice = !stage.showManualTerminal && conv.snapshot.mode === "terminal_fallback" && conv.snapshot.fallbackReason !== null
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
      onOpenTerminalFallback={props.onOpenTerminal} onQuote={props.onQuote}
      onCancelRetry={conv.cancelRetryingMessage}
      onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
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

export interface TerminalScreenVisibilityInput {
  readonly manualTerminalMode: boolean;
  readonly sessionsOpen: boolean;
  readonly mode: ConversationViewMode;
  readonly fallbackTerminalId: TerminalId | null;
}

export function isTerminalScreenVisible(state: TerminalScreenVisibilityInput): boolean {
  const showManualTerminal = state.manualTerminalMode && state.fallbackTerminalId !== null;
  const showSessionsList = !showManualTerminal && state.sessionsOpen;
  return !showSessionsList && (showManualTerminal || state.mode === "terminal_fallback") && state.fallbackTerminalId !== null;
}

interface ShowLatestInput {
  readonly viewingSessionId: ConversationSessionId | null;
  readonly currentMode: ConversationViewMode;
  readonly currentFallbackTerminalId: TerminalId | null;
  readonly agentOrLastTerminalId: TerminalId | null;
  readonly cachedCurrentPage: GetConversationOutput | undefined;
}

function resolveStateAfterShowLatest(params: ShowLatestInput): TerminalScreenVisibilityInput {
  if (params.viewingSessionId === null) {
    return {
      manualTerminalMode: false,
      sessionsOpen: false,
      mode: params.currentMode,
      fallbackTerminalId: params.currentFallbackTerminalId,
    };
  }
  const cached = params.cachedCurrentPage;
  if (cached === undefined) {
    return {
      manualTerminalMode: false,
      sessionsOpen: false,
      mode: "loading",
      fallbackTerminalId: params.agentOrLastTerminalId,
    };
  }
  return {
    manualTerminalMode: false,
    sessionsOpen: false,
    mode: cached.mode,
    fallbackTerminalId: cached.mode === "terminal_fallback" ? cached.terminalId : params.agentOrLastTerminalId,
  };
}

/**
 * Showing the latest redraws twice: first with the conversation still on screen, then with the current one
 * (the same state unless an old session was open). The terminal input survives only if both show the terminal.
 */
function keepsTerminalScreenOnShowLatest(params: ShowLatestInput): boolean {
  const beforeSwitch: TerminalScreenVisibilityInput = {
    manualTerminalMode: false,
    sessionsOpen: false,
    mode: params.currentMode,
    fallbackTerminalId: params.currentFallbackTerminalId,
  };
  return isTerminalScreenVisible(beforeSwitch) && isTerminalScreenVisible(resolveStateAfterShowLatest(params));
}

function useStageLayoutState(agent: AgentSummary | null, conv: ReturnType<typeof useConversation>, manualTerminalMode: boolean) {
  const [lastTerminalId, setLastTerminalId] = useState<TerminalId | null>(agent?.terminalId ?? null);
  if (agent !== null && agent.terminalId !== lastTerminalId) setLastTerminalId(agent.terminalId);
  const fallbackTerminalId = conv.snapshot.fallbackTerminalId ?? agent?.terminalId ?? lastTerminalId;
  const showManualTerminal = manualTerminalMode && fallbackTerminalId !== null;
  const showSessionsList = !showManualTerminal && conv.sessionsOpen;
  const isShowingTerminal = isTerminalScreenVisible({
    manualTerminalMode,
    sessionsOpen: conv.sessionsOpen,
    mode: conv.snapshot.mode,
    fallbackTerminalId,
  });
  const viewedSession = conv.viewingSessionId !== null ? (conv.sessions.find((s) => s.sessionId === conv.viewingSessionId) ?? null) : null;
  return { fallbackTerminalId, lastTerminalId, showManualTerminal, showSessionsList, isShowingTerminal, hideBottomDock: showManualTerminal || showSessionsList, viewedSession };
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
          locale={viewProps.locale} viewingPrevious={conv.viewingSessionId !== null}
          refreshingCached={conv.snapshot.refreshingCached} mode={conv.snapshot.mode}
          outdatedReason={conv.snapshot.possiblyOutdated?.reason ?? null}
          errorCode={visibleErrorCode} errorDetail={visibleErrorCode === null ? null : conv.snapshot.errorDetail}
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
  const { unsent } = viewProps.quotesController;
  const composerDraft = useComposerDraft({
    store: unsent.composer, draftKey: viewProps.agentId, apiBundle: viewProps.apiBundle, onUnauthorized: viewProps.onUnauthorized,
    onVersionMismatch: viewProps.onVersionMismatch,
    onComposerDraftChange: viewProps.agent !== null ? viewProps.onComposerDraftChange : undefined,
  });
  const viewingPrevious = conv.viewingSessionId !== null;
  const { snapshot, submitAnswer, clearPostDenyPrompt } = viewProps.questionsController;
  const machineCode = viewProps.agent?.machineCode ?? extractMachineCode(viewProps.agentId);
  const loginQuestion = selectEarliestPendingLoginQuestion(snapshot.questions, viewProps.agentId, machineCode);
  const activeQuestion = canRenderInteractiveQuestionDock(viewingPrevious, props.isTerminalScreen, viewProps.agent, loginQuestion !== null)
    ? selectEarliestPendingDockQuestion(snapshot.questions, viewProps.agentId) : null;
  const swapGuard = useDockCardSwapGuard(viewProps.agentId, activeQuestion);

  if (activeQuestion?.kind === "approval" && activeQuestion.approval !== undefined) {
    return (
      <ApprovalDockPanel
        key={activeQuestion.id} locale={viewProps.locale} question={activeQuestion} detail={activeQuestion.approval}
        isSubmitting={snapshot.submittingIds.has(activeQuestion.id)} quotes={quotes.quotes} onRemoveQuote={quotes.onRemoveQuote}
        swapGuard={swapGuard}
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
        draftStore={unsent.ask} swapGuard={swapGuard}
        onSubmitAnswer={(questionId, answer) => { submitAnswer(questionId, answer); }} onOpenTerminal={props.onOpenTerminal}
      />
    );
  }

  return (
    <MessageComposer
      locale={viewProps.locale} apiBundle={viewProps.apiBundle} draft={composerDraft}
      conversationBlocks={conv.snapshot.blocks} onSendStart={conv.beginSend}
      agent={viewProps.agent} projectName={viewProps.projectName} viewingPreviousSession={viewingPrevious}
      isDisconnected={viewProps.isDisconnected === true} loginQuestion={loginQuestion}
      postDenyPrompt={!viewingPrevious && snapshot.postDenyByAgent[viewProps.agentId] !== undefined}
      sessionSwitchBus={props.sessionSwitchBus} quotes={quotes.quotes} onRemoveQuote={quotes.onRemoveQuote} onQuotesSent={quotes.onQuotesSent}
      onBackToCurrentSession={props.onBackToCurrent} onOpenTerminalFallback={props.onOpenTerminal}
      onMessageSent={(output, sentText) => { clearPostDenyPrompt(viewProps.agentId); conv.recordSentMessage(output, sentText); props.onBumpScroll(); }}
      onTransientSendFailure={(entry) => { clearPostDenyPrompt(viewProps.agentId); conv.enqueueRetryingMessage(entry); props.onBumpScroll(); }}
      onUnauthorized={viewProps.onUnauthorized} onVersionMismatch={viewProps.onVersionMismatch}
    />
  );
}

export function ConversationView(props: ConversationViewProps): ReactElement {
  const { locale, apiBundle, agentId, agent, onUnauthorized, onVersionMismatch } = props;
  const [manualTerminalMode, setManualTerminalMode] = useState<boolean>(false);
  const [scrollNonce, setScrollNonce] = useState<number>(0);
  const [quotaFetchFailure, setQuotaFetchFailure] = useState<ScopedAgentQuotaFailure | null>(null);
  const [quotaDetailsOpenNonce, setQuotaDetailsOpenNonce] = useState<number>(0);
  const conv = useConversation({
    agentId, outbound: props.quotesController.unsent.outbound, apiBundle, conversationStreamAdapter: props.conversationStreamAdapter,
    conversationCache: props.conversationCache, onUnauthorized, onVersionMismatch,
  });
  const { sessionSwitchBus, selectSession } = useSessionSwitch(conv.selectSession);
  const quotes = useAgentQuoteHandlers(agentId, props.quotesController);
  const stage = useStageLayoutState(agent, conv, manualTerminalMode);
  const isMainConversation = !stage.showManualTerminal && !stage.showSessionsList && conv.viewingSessionId === null;
  const agentQuota = useAgentQuota({
    agentId: agent !== null ? agentId : null, modelId: conv.snapshot.telemetry?.modelId ?? null,
    enabled: isMainConversation && agent !== null, telemetryRefreshKey: conv.snapshot.telemetryVersion,
    detailsOpenNonce: quotaDetailsOpenNonce, onFetchFailureChange: setQuotaFetchFailure, apiBundle, onUnauthorized, onVersionMismatch,
  });
  const { clearPostDenyPrompt } = props.questionsController;
  const decisionCount = props.questionsController.snapshot.decisionsByAgent[agentId]?.length ?? 0;

  useEffect(() => () => { clearPostDenyPrompt(agentId); }, [agentId, clearPostDenyPrompt]);
  const { onQuotesSent } = quotes;
  useEffect(() => {
    if (conv.viewingSessionId !== null || conv.snapshot.mode !== "conversation" || conv.snapshot.refreshingCached) return undefined;
    const { composer } = props.quotesController.unsent;
    const reconcile = (): void => {
      const matched = composer.reconcileRestoredPendingSend(
        agentId, conv.snapshot.blocks, conv.snapshot.queuedMessages, formatQuotedMessage,
      );
      if (matched !== null && matched.quotes.length > 0) onQuotesSent(matched.quotes);
    };
    reconcile();
    return composer.subscribe(reconcile);
  }, [agentId, conv.snapshot.blocks, conv.snapshot.mode, conv.snapshot.queuedMessages, conv.snapshot.refreshingCached, conv.viewingSessionId, props.quotesController.unsent, onQuotesSent]);

  const { closeSessions, sessionsOpen, viewingSessionId } = conv;
  const { fallbackTerminalId, lastTerminalId } = stage;
  const currentMode = conv.snapshot.mode;
  const agentTerminalId = agent?.terminalId ?? null;
  const conversationCache = props.conversationCache;
  useEffect(() => questionFocus.subscribeShowLatest((targetAgentId) => {
    if (targetAgentId !== agentId) return;
    const cachedCurrentPage = viewingSessionId !== null ? conversationCache?.get(agentId) : undefined;
    const keepsTerminal = keepsTerminalScreenOnShowLatest({
      viewingSessionId,
      currentMode,
      currentFallbackTerminalId: fallbackTerminalId,
      agentOrLastTerminalId: agentTerminalId ?? lastTerminalId,
      cachedCurrentPage,
    });
    if (!keepsTerminal) discardHeldTerminalComposition();
    setManualTerminalMode(false);
    if (viewingSessionId !== null) selectSession(null);
    else if (sessionsOpen) closeSessions();
    setScrollNonce((n) => n + 1);
  }), [agentId, agentTerminalId, closeSessions, conversationCache, currentMode, fallbackTerminalId, lastTerminalId, selectSession, sessionsOpen, viewingSessionId]);
  const openTerminal = (): void => { conv.closeSessions(); setManualTerminalMode(true); };
  const closeSessionsToChat = (): void => {
    if (conv.viewingSessionId !== null) selectSession(null);
    else conv.closeSessions();
  };

  return (
    <section className={stage.isShowingTerminal ? "conversation-view conversation-view--terminal" : "conversation-view"} data-testid="conversation-view">
      <ConversationHeaderBar
        locale={locale} agent={agent} telemetry={conv.snapshot.telemetry} quota={agentQuota}
        quotaFetchFailure={quotaFetchFailure?.agentId === agentId ? quotaFetchFailure.failure : null}
        referenceNowMs={props.referenceNowMs} isDisconnected={props.isDisconnected === true}
        manualTerminalMode={stage.showManualTerminal} sessionsOpen={stage.showSessionsList}
        viewingPreviousSession={conv.viewingSessionId !== null ? { order: stage.viewedSession?.order ?? null, startedAt: stage.viewedSession?.startedAt ?? null } : null}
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
