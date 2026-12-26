import type { AgentSummary, DeviceName, ExchangePairingInput, PlainTerminalSummary } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import { BoardAlerts, doesOfflineNoticeShowTailscaleHint, resolveVisibleBoardAlerts, useForegroundQuietWindow } from "./agents/alerts/BoardAlerts.tsx";
import { useRecentErrorsBoardState } from "./agents/alerts/use-recent-errors-nav.ts";
import { clearLastBoardSelection, useRestoreLastSelection, useVersionMismatchController, writeLastBoardSelection } from "./agents/sidebar/board-reload-state.ts";
import { defaultReloadPage, formatBoardDocumentTitle, readIsWideViewport, subscribeWideViewport } from "./agents/sidebar/board-viewport.ts";
import { isMainStageSubpage, type MainStagePage } from "./agents/sidebar/MainStageSubpage.tsx";
import { useBoardRuntimeAlerts } from "./alerts/BoardRuntimeAlerts.tsx";
import { BoardMainView, type BoardSelection } from "./BoardMainView.tsx";
import { notifyUnsentDraftChange } from "./conversation/delivery/unsent-drafts.ts";
import { useAutoOpenFirstPinned } from "./conversation/pin/pinned-items.ts";
import { DevicesView } from "./pairing/devices/DevicesView.tsx";
import { deriveDefaultDeviceName, resolveSubmittedDeviceName } from "./pairing/exchange/device-environment.ts";
import { PairingPage, type PairingViewMode } from "./pairing/exchange/PairingPage.tsx";
import { useExchangePairingAction } from "./pairing/exchange/use-pairing-exchange.ts";
import { useForegroundVersionUpdate } from "./pairing/shell/foreground-version-update.ts";
import { detectInitialLocale, persistLocale, readStoredLocale, toggleLocale } from "./pairing/shell/locale.ts";
import { useQuestionsController } from "./questions/use-questions.ts";
import type { BoardApiErrorCode } from "./shared/api/api-client.ts";
import { OfflineNoticeTailscaleHintContext } from "./shared/shell/tailscale-hint-context.ts";
import { formatBoardShellClassName, isViewportLockedDetailOpen, useDetailShellViewport } from "./shared/shell/visual-viewport.ts";
import { useClockTickEffect, useCodeExchangeEffect, useCredentialHydrationEffect, useEventStreamEffect, useHashCodeListener, useOfflineClockEffect, useScrollbarActivity, useServerDefaultLocaleEffect } from "./use-board-effects.ts";
import { initBoardSession, useAlertErrorState, useMarkReadAction, usePinTerminalAction, useQuoteDrafts, useRenameAgentAction, useSessionAuthHandlers, type BoardSessionOptions, type BoardSessionSetup, type PendingCodeAttempt } from "./use-board-session.ts";

export interface BoardAppProps extends BoardSessionOptions {
  readonly initialLocale?: Locale; readonly now?: () => number; readonly tickIntervalMs?: number;
  readonly pairingSuccessDelayMs?: number; readonly onReload?: () => void;
}

const DEFAULT_TICK_INTERVAL_MS = 15_000;

interface BoardRuntimeProps {
  readonly locale: Locale; readonly onToggleLocale: () => void;
  readonly allowServerDefaultLocale: boolean; readonly isManualLocale: () => boolean;
  readonly onApplyServerDefaultLocale: (next: Locale) => void;
  readonly session: BoardSessionSetup; readonly now: () => number; readonly tickIntervalMs: number;
  readonly pairingSuccessDelayMs?: number | undefined; readonly onReload: () => void;
  readonly onBuildUpdateReload?: (() => void) | undefined;
}

function useBoardEffectsBundle(params: {
  readonly props: BoardRuntimeProps; readonly token: string | null; readonly setToken: (next: string | null) => void;
  readonly versionMismatch: boolean; readonly disconnectedSinceMs: number | null; readonly hasPendingPairing: boolean;
  readonly isPairingActive: () => boolean; readonly onPairingStarted: () => void;
  readonly pendingAttempt: PendingCodeAttempt | null; readonly setPendingAttempt: (next: PendingCodeAttempt | null) => void;
  readonly getDeviceName: () => DeviceName; readonly setNowMs: (ms: number) => void;
  readonly triggerExchange: (input: ExchangePairingInput) => void;
  readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
}): void {
  const { props } = params;
  useCredentialHydrationEffect({ session: props.session, hasToken: params.token !== null, hasPendingPairing: params.hasPendingPairing, isPairingActive: params.isPairingActive, onTokenHydrated: params.setToken });
  const nextAttemptIdRef = useRef<number>(props.session.initialAttempt !== null ? 2 : 1);
  useHashCodeListener({
    locationTarget: props.session.locationTarget, enabled: !props.session.deviceEnvironment.requiresHomeScreenGuide, getDeviceName: params.getDeviceName,
    onNewCode: (nextCode, deviceName) => {
      params.onPairingStarted();
      const attemptId = nextAttemptIdRef.current; nextAttemptIdRef.current += 1;
      params.setPendingAttempt({ code: nextCode, deviceName, attemptId });
    },
  });
  useCodeExchangeEffect(params.pendingAttempt, params.triggerExchange);
  useEventStreamEffect({ token: params.token, session: props.session, now: props.now, onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch });
  useServerDefaultLocaleEffect({
    enabled: props.allowServerDefaultLocale, token: params.token, versionMismatch: params.versionMismatch, apiBundle: props.session.apiBundle,
    isManualLocale: props.isManualLocale, onApplyLocale: props.onApplyServerDefaultLocale, onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
  });
  useClockTickEffect({ active: params.token !== null, now: props.now, tickIntervalMs: props.tickIntervalMs, onTick: params.setNowMs });
  useOfflineClockEffect({ disconnectedSinceMs: params.disconnectedSinceMs, boardStore: props.session.boardStore, now: props.now, onTick: params.setNowMs });
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function createSelectionHandlers(params: {
  readonly markRead: (agent: AgentSummary) => void; readonly setSelection: (next: BoardSelection | null) => void;
  readonly onManualNavigate?: () => void; readonly persist?: boolean; readonly skipMarkReadWhenHidden?: boolean;
}) {
  const save = (next: BoardSelection | null): void => {
    if (params.persist !== true) return;
    if (next === null) clearLastBoardSelection(); else writeLastBoardSelection(next);
  };
  return {
    selectAgent: (agent: AgentSummary): void => {
      params.onManualNavigate?.(); const next: BoardSelection = { kind: "agent", agentId: agent.id };
      save(next); params.setSelection(next);
      if (agent.status === "new_reply" && !(params.skipMarkReadWhenHidden === true && isDocumentHidden())) params.markRead(agent);
    },
    selectAgentById: (agentId: AgentSummary["id"]): void => {
      params.onManualNavigate?.(); const next: BoardSelection = { kind: "agent", agentId }; save(next); params.setSelection(next);
    },
    selectTerminal: (terminal: PlainTerminalSummary): void => {
      params.onManualNavigate?.(); const next: BoardSelection = { kind: "terminal", terminalId: terminal.id }; save(next); params.setSelection(next);
    },
    clearSelection: (): void => { params.onManualNavigate?.(); save(null); params.setSelection(null); },
  };
}

function useBoardRuntimeState(props: BoardRuntimeProps) {
  const [token, setToken] = useState<string | null>(props.session.initialToken);
  const [pendingAttempt, setPendingAttempt] = useState<PendingCodeAttempt | null>(props.session.initialAttempt);
  const [customDeviceName, setCustomDeviceName] = useState<string | null>(null);
  const [versionMismatch, setVersionMismatch] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(() => props.now());
  const [selectionState, setSelectionState] = useState<{ readonly value: BoardSelection | null; readonly isAuto: boolean }>({ value: null, isAuto: false });
  const [activeMainPage, setActiveMainPage] = useState<MainStagePage | null>(null);
  const skipAutoSignInRef = useRef<boolean>(props.session.initialToken !== null || props.session.initialAttempt !== null);
  const markPairingStarted = (): void => { skipAutoSignInRef.current = true; };
  const alerts = useAlertErrorState();
  const quotesController = useQuoteDrafts(props.session);
  const snapshot = useSyncExternalStore((l) => props.session.boardStore.subscribe(l), () => props.session.boardStore.getSnapshot());
  const authHandlers = useSessionAuthHandlers({
    session: props.session, clearQuotes: quotesController.clearAll,
    onResetUiState: () => { setPendingAttempt(null); setSelectionState({ value: null, isAuto: false }); setActiveMainPage(null); setToken(null); },
    setVersionMismatch, setErrorState: alerts.setErrorState,
  });
  const actionParams = {
    session: props.session, onTokenIssued: setToken, onCodeSettled: (): void => { setPendingAttempt(null); },
    onUnauthorized: authHandlers.handleUnauthorized, onVersionMismatch: authHandlers.handleVersionMismatch, onError: alerts.setErrorState,
  };
  const exchange = useExchangePairingAction({
    apiBundle: props.session.apiBundle, credentialStore: props.session.credentialStore,
    boardStore: props.session.boardStore, tokenHolder: props.session.tokenHolder,
    serviceWorkerContainer: props.session.serviceWorkerContainer,
    pairingSuccessDelayMs: props.pairingSuccessDelayMs, onPairingStarted: markPairingStarted,
    onPairingSucceeded: () => { clearLastBoardSelection(); quotesController.clearAll(); }, onUnauthenticatedFallback: () => { clearLastBoardSelection(); quotesController.clearAll(); },
    onTokenIssued: setToken, onCodeSettled: actionParams.onCodeSettled,
    onVersionMismatch: authHandlers.handleVersionMismatch, onError: alerts.setErrorState,
  });
  const { bindCancelTakeover } = authHandlers;
  useEffect(() => { bindCancelTakeover(exchange.cancelPendingTakeover); }, [bindCancelTakeover, exchange.cancelPendingTakeover]);
  const outboundRef = useRef(quotesController.unsent.outbound);
  const authLinkRef = useRef({ apiBundle: props.session.apiBundle, onUnauthorized: authHandlers.handleUnauthorized, onVersionMismatch: authHandlers.handleVersionMismatch });
  useLayoutEffect(() => {
    outboundRef.current = quotesController.unsent.outbound;
    authLinkRef.current = { apiBundle: props.session.apiBundle, onUnauthorized: authHandlers.handleUnauthorized, onVersionMismatch: authHandlers.handleVersionMismatch };
  });
  useLayoutEffect(() => {
    if (token === null) { outboundRef.current.bindLink(null); return; }
    outboundRef.current.bindLink({
      apiBundle: props.session.apiBundle,
      onUnauthorized: () => { authLinkRef.current.onUnauthorized(); },
      onVersionMismatch: () => { authLinkRef.current.onVersionMismatch(); },
    });
  }, [props.session.apiBundle, token]);
  const questionsController = useQuestionsController({
    token, questionsSyncTrigger: snapshot.questionsSyncTrigger, apiBundle: props.session.apiBundle,
    questionStore: props.session.questionStore, onUnauthorized: authHandlers.handleUnauthorized,
    onVersionMismatch: authHandlers.handleVersionMismatch,
  });
  const isDisconnected = snapshot.connectionState === "reconnecting" || snapshot.connectionState === "offline";
  const disconnectedSinceMs = token !== null && !versionMismatch && isDisconnected ? snapshot.disconnectedSinceMs : null;
  const getDeviceName = (): DeviceName =>
    resolveSubmittedDeviceName(customDeviceName ?? deriveDefaultDeviceName(props.locale, props.session.deviceEnvironment), deriveDefaultDeviceName(props.locale, props.session.deviceEnvironment));
  const hasPendingPairing = pendingAttempt !== null || exchange.transition.phase !== "idle";
  useBoardEffectsBundle({
    props, token, setToken, versionMismatch, disconnectedSinceMs, hasPendingPairing, isPairingActive: () => skipAutoSignInRef.current,
    onPairingStarted: markPairingStarted, pendingAttempt, setPendingAttempt, getDeviceName, setNowMs,
    triggerExchange: exchange.exchangeInput, onUnauthorized: authHandlers.handleUnauthorized, onVersionMismatch: authHandlers.handleVersionMismatch,
  });
  return {
    token, pendingAttempt, customDeviceName, setCustomDeviceName, markPairingStarted, ...alerts, versionMismatch,
    nowMs, snapshot, isDisconnected, disconnectedSinceMs, selection: selectionState.value, isAutoSelection: selectionState.isAuto,
    setSelectionState, activeMainPage, setActiveMainPage, exchange,
    markRead: useMarkReadAction(actionParams), renameAgent: useRenameAgentAction(actionParams),
    pinTerminal: usePinTerminalAction(actionParams), questionsController, quotesController, ...authHandlers,
  };
}

function usePinnedDefaultNavigation(
  state: ReturnType<typeof useBoardRuntimeState>,
  apiBundle: BoardSessionSetup["apiBundle"],
  suppressAutoOpen: boolean,
  waitForAlertPickup: boolean,
) {
  const autoOpenNav = createSelectionHandlers({
    markRead: state.markRead, setSelection: (next) => { state.setSelectionState({ value: next, isAuto: true }); },
    persist: true, skipMarkReadWhenHidden: true,
  });
  const hasAnySelection = state.selection !== null || state.activeMainPage !== null;
  const restore = useRestoreLastSelection({
    isAuthenticated: state.token !== null, hasSnapshot: state.snapshot.hasSnapshot, projects: state.snapshot.projects,
    hasSelection: hasAnySelection, suppressRestore: suppressAutoOpen, waitForAlertPickup,
    onRestoreAgent: autoOpenNav.selectAgent, onRestoreTerminal: autoOpenNav.selectTerminal,
  });
  const autoOpen = useAutoOpenFirstPinned({
    isAuthenticated: state.token !== null, hasSnapshot: state.snapshot.hasSnapshot, projects: state.snapshot.projects,
    hasSelection: hasAnySelection || suppressAutoOpen || restore.hasRestorableSelection,
    waitForAlertPickup,
    onSelectAgent: autoOpenNav.selectAgent, onSelectTerminal: autoOpenNav.selectTerminal,
  });
  const { setActiveMainPage } = state;
  const markNav = (): void => { restore.markManualNavigation(); autoOpen.markManualNavigation(); };
  const recentErrors = useRecentErrorsBoardState({
    enabled: state.token !== null && !state.versionMismatch && state.snapshot.hasSnapshot, apiBundle, onManualNavigate: markNav,
    onSelectRecentErrorsPage: useCallback((): void => { setActiveMainPage("recent_errors"); }, [setActiveMainPage]),
    onToggleRecentErrorsPage: useCallback((): void => { setActiveMainPage((prev) => (prev === "recent_errors" ? null : "recent_errors")); }, [setActiveMainPage]),
    onVersionMismatch: state.handleVersionMismatch,
  });
  const handlers = createSelectionHandlers({
    markRead: state.markRead, setSelection: (next) => { state.setSelectionState({ value: next, isAuto: false }); },
    onManualNavigate: markNav, persist: true,
  });
  return {
    ...handlers, recentErrorsViewModel: recentErrors.viewModel,
    openMainPage: (page: MainStagePage): void => { markNav(); recentErrors.clearHighlight(); setActiveMainPage((prev) => (prev === page ? null : page)); },
    closeMainPage: (): void => { recentErrors.clearHighlight(); setActiveMainPage(null); },
  };
}

function resolvePairingViewMode(state: ReturnType<typeof useBoardRuntimeState>): PairingViewMode {
  const { transition } = state.exchange;
  if (transition.phase === "succeeded") return { kind: "succeeded", deviceName: transition.deviceName };
  if (transition.phase === "exchanging") return { kind: "exchanging", deviceName: transition.deviceName, formattedShortCode: transition.formattedShortCode };
  if (state.pendingAttempt !== null) return { kind: "exchanging", deviceName: state.pendingAttempt.deviceName, formattedShortCode: null };
  return { kind: "form" };
}

function buildPairingView(props: BoardRuntimeProps, state: ReturnType<typeof useBoardRuntimeState>, activeError: BoardApiErrorCode | null): ReactElement {
  return (
    <PairingPage
      locale={props.locale} deviceEnvironment={props.session.deviceEnvironment} customDeviceName={state.customDeviceName} onChangeDeviceName={state.setCustomDeviceName}
      isSubmitting={state.exchange.isSubmittingShortCode || state.exchange.isAwaitingTakeover} viewMode={resolvePairingViewMode(state)} activeError={activeError}
      rateLimitRetrySeconds={state.rateLimitRetrySeconds} onToggleLocale={props.onToggleLocale} onEnterBoard={state.exchange.enterBoardNow}
      onSubmitShortCode={(shortCode, deviceName) => {
        state.markPairingStarted(); state.setErrorState(null, null); props.session.boardStore.setError(null);
        state.exchange.exchangeInput({ kind: "short_code", shortCode, deviceName });
      }}
      onInvalidShortCode={() => { state.setErrorState("INVALID_ONE_TIME_CODE", null); }}
    />
  );
}

function buildDevicesView(props: BoardRuntimeProps, state: ReturnType<typeof useBoardRuntimeState>, alertsNode: ReactElement): ReactElement | null {
  if (state.activeMainPage !== "devices" || state.token === null) return null;
  return <DevicesView locale={props.locale} apiBundle={props.session.apiBundle} now={props.now} nowMs={state.nowMs} alertsNode={alertsNode} onUnauthorized={state.handleUnauthorized} onVersionMismatch={state.handleVersionMismatch} />;
}

function useBoardAlertsView(
  props: BoardRuntimeProps, state: ReturnType<typeof useBoardRuntimeState>,
  versionUpdate: ReturnType<typeof useForegroundVersionUpdate>,
  mismatchCtrl: ReturnType<typeof useVersionMismatchController>,
  pageAlertStackNode: ReactElement | null,
) {
  const isForegroundQuiet = useForegroundQuietWindow({ sessionKey: !state.versionMismatch ? state.token : null, boardStore: props.session.boardStore });
  const visibleAlerts = resolveVisibleBoardAlerts({
    isAuthenticated: state.token !== null, disconnectedSinceMs: state.disconnectedSinceMs, isForegroundQuiet,
    bannerError: state.bannerError, bannerErrorDetail: state.bannerErrorDetail, storeError: state.snapshot.errorCode, storeErrorDetail: state.snapshot.errorDetail,
  });
  const offlineNotice = { versionMismatch: state.versionMismatch, isOffline: visibleAlerts.showOfflineNotice, isHostUnreachable: state.snapshot.hostUnreachable };
  const alertsNode = (
    <>
      <BoardAlerts
        locale={props.locale} {...offlineNotice} versionMismatchStatus={mismatchCtrl.status} onReloadForVersionMismatch={mismatchCtrl.reloadNow}
        activeError={visibleAlerts.authenticatedError} activeErrorDetail={visibleAlerts.authenticatedErrorDetail}
        rateLimitRetrySeconds={state.rateLimitRetrySeconds} updateAvailable={versionUpdate.updateAvailable} onReloadForUpdate={versionUpdate.reloadNow}
        onDismissError={() => { state.setErrorState(null, null); props.session.boardStore.setError(null); }}
      />
      {pageAlertStackNode}
    </>
  );
  return { isForegroundQuiet, visibleAlerts, offlineShowsTailscaleHint: doesOfflineNoticeShowTailscaleHint(offlineNotice), alertsNode };
}

function useBoardNavWithAlerts(props: BoardRuntimeProps, state: ReturnType<typeof useBoardRuntimeState>, isWideViewport: boolean) {
  const navRef = useRef<{ selectAgent: (agent: AgentSummary) => void; selectAgentById: (agentId: AgentSummary["id"]) => void } | null>(null);
  const runtimeAlerts = useBoardRuntimeAlerts({
    locale: props.locale, token: state.token, snapshot: state.snapshot, isWideViewport, activeMainPage: state.activeMainPage, selection: state.selection,
    apiBaseUrl: props.session.apiBaseUrl, apiBundle: props.session.apiBundle, boardStore: props.session.boardStore, deviceEnvironment: props.session.deviceEnvironment,
    locationTarget: props.session.locationTarget, onClearMainPage: () => { state.setActiveMainPage(null); },
    onOverviewAlertLanding: clearLastBoardSelection,
    onSelectAgent: (agent) => { navRef.current?.selectAgent(agent); }, onSelectAgentById: (agentId) => { navRef.current?.selectAgentById(agentId); },
  });
  const nav = usePinnedDefaultNavigation(state, props.session.apiBundle, runtimeAlerts.hasInitialAlertTarget, runtimeAlerts.waitForAlertPickup);
  useLayoutEffect(() => { navRef.current = { selectAgent: nav.selectAgent, selectAgentById: nav.selectAgentById }; });
  return { nav, pageAlertStackNode: runtimeAlerts.pageAlertStackNode };
}

function BoardRuntime(props: BoardRuntimeProps): ReactElement {
  const state = useBoardRuntimeState(props);
  const isWideViewport = useSyncExternalStore(subscribeWideViewport, readIsWideViewport, () => false);
  const { nav, pageAlertStackNode } = useBoardNavWithAlerts(props, state, isWideViewport);
  const composerHasDraftRef = useRef<boolean>(false);
  const handleComposerDraftChange = useCallback((hasDraft: boolean): void => {
    if (composerHasDraftRef.current === hasDraft) return;
    composerHasDraftRef.current = hasDraft;
    notifyUnsentDraftChange();
  }, []);
  const hasUnsentDraft = (): boolean => composerHasDraftRef.current || state.quotesController.hasAnyQuotes?.() === true;
  const versionUpdate = useForegroundVersionUpdate({ disabled: state.versionMismatch, onReload: props.onBuildUpdateReload, fetchHealth: props.session.apiBundle.fetchHealth, hasUnsentDraft });
  const isAuthenticated = state.token !== null;
  const mismatchCtrl = useVersionMismatchController({
    versionMismatch: state.versionMismatch, isConnectedWithSnapshot: isAuthenticated && !state.versionMismatch && state.snapshot.hasSnapshot && state.snapshot.connectionState === "connected",
    hasUnsentDraft, fetchHealth: props.session.apiBundle.fetchHealth, onReload: props.onReload,
  });
  useLayoutEffect(() => {
    if (typeof document !== "undefined") document.title = formatBoardDocumentTitle(props.locale, isAuthenticated ? state.snapshot.waitingAgentCount : 0);
  }, [isAuthenticated, props.locale, state.snapshot.waitingAgentCount]);
  const hasMainSubpageOpen = isMainStageSubpage(state.activeMainPage);
  const hasDetailOpen = isViewportLockedDetailOpen({
    isAuthenticated, isWorkspaceReady: state.snapshot.hasSnapshot || state.versionMismatch || hasMainSubpageOpen, isWideViewport,
    hasSelection: state.selection !== null, isDevicesOpen: state.activeMainPage === "devices", hasMainSubpageOpen,
  });
  const { shellRef, isKeyboardOpen } = useDetailShellViewport(hasDetailOpen);
  const { isForegroundQuiet, visibleAlerts, offlineShowsTailscaleHint, alertsNode } = useBoardAlertsView(props, state, versionUpdate, mismatchCtrl, pageAlertStackNode);
  return (
    <OfflineNoticeTailscaleHintContext value={offlineShowsTailscaleHint}>
      <div ref={shellRef} className={formatBoardShellClassName({ detailOpen: hasDetailOpen, keyboardOpen: isKeyboardOpen, offline: state.isDisconnected })}>
        <main className="board-main flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col">
          {!isAuthenticated ? alertsNode : null}
          <BoardMainView
            locale={props.locale} apiBundle={props.session.apiBundle}
            conversationStreamAdapter={props.session.conversationStreamAdapter} conversationCache={props.session.conversationCache} terminalScreenStreamAdapter={props.session.terminalScreenStreamAdapter}
            questionsController={state.questionsController} quotesController={state.quotesController} isAuthenticated={isAuthenticated}
            pairingView={buildPairingView(props, state, !isAuthenticated && !state.versionMismatch ? visibleAlerts.rawActiveError : null)}
            devicesView={buildDevicesView(props, state, alertsNode)} activeMainPage={state.activeMainPage}
            onOpenMainPage={nav.openMainPage} onCloseMainPage={nav.closeMainPage} onToggleLocale={props.onToggleLocale}
            recentErrors={nav.recentErrorsViewModel}
            isDisconnected={state.isDisconnected} isForegroundQuiet={isForegroundQuiet} versionMismatch={state.versionMismatch} isWideViewport={isWideViewport}
            alertsNode={isAuthenticated ? alertsNode : null} snapshot={state.snapshot} referenceNowMs={state.nowMs + state.snapshot.serverTimeOffsetMs}
            selection={state.selection} isAutoSelection={state.isAutoSelection}
            onSelectAgent={nav.selectAgent} onSelectAgentId={nav.selectAgentById} onMarkReadAgent={state.markRead}
            onRenameAgent={(agent, name) => state.renameAgent(agent.id, name)} onTogglePin={state.pinTerminal}
            onSelectTerminal={nav.selectTerminal} onClearSelection={nav.clearSelection} onComposerDraftChange={handleComposerDraftChange}
            onUnauthorized={state.handleUnauthorized} onVersionMismatch={state.handleVersionMismatch}
          />
        </main>
      </div>
    </OfflineNoticeTailscaleHintContext>
  );
}

export function BoardApp(props: BoardAppProps): ReactElement {
  useScrollbarActivity();
  const [locale, setLocale] = useState<Locale>(() => props.initialLocale ?? detectInitialLocale());
  const manualLocaleRef = useRef<boolean>(props.initialLocale !== undefined || readStoredLocale() !== null);
  const [session] = useState<BoardSessionSetup>(() => initBoardSession(props, locale));
  useEffect(() => { if (typeof document !== "undefined") document.documentElement.lang = locale; }, [locale]);
  const isManualLocale = useCallback((): boolean => manualLocaleRef.current || readStoredLocale() !== null, []);
  const handleToggleLocale = useCallback((): void => {
    manualLocaleRef.current = true; setLocale((prev) => { const next = toggleLocale(prev); persistLocale(next); return next; });
  }, []);
  return (
    <QueryClientProvider client={session.queryClient}>
      <BoardRuntime
        locale={locale} onToggleLocale={handleToggleLocale} allowServerDefaultLocale={props.initialLocale === undefined}
        isManualLocale={isManualLocale} onApplyServerDefaultLocale={setLocale} session={session}
        now={props.now ?? Date.now} tickIntervalMs={props.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS}
        pairingSuccessDelayMs={props.pairingSuccessDelayMs} onReload={props.onReload ?? defaultReloadPage}
        onBuildUpdateReload={props.onReload}
      />
    </QueryClientProvider>
  );
}
