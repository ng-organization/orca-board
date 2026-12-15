import type { AgentSummary, PlainTerminalSummary } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement,
} from "react";
import type { BoardApiErrorCode } from "./shared/api-client.ts";
import { formatOfflineDuration } from "./shared/duration.ts";
import { detectInitialLocale, persistLocale, toggleLocale } from "./pairing/locale.ts";
import {
  useClockTickEffect, useCodeExchangeEffect, useCredentialHydrationEffect,
  useEventStreamEffect, useHashCodeListener, useOfflineClockEffect,
} from "./use-board-effects.ts";
import {
  initBoardSession, useExchangeCodeAction, useMarkReadAction, usePinTerminalAction,
  useQuoteDrafts, useRenameAgentAction,
  type BoardSessionOptions, type BoardSessionSetup, type PendingCodeAttempt,
} from "./use-board-session.ts";
import { useAutoOpenFirstPinned } from "./conversation/pin/pinned-items.ts";
import { useQuestionsController } from "./questions/use-questions.ts";
import { BoardAlerts, BoardHeader } from "./agents/BoardHeader.tsx";
import { BoardMainView, type BoardSelection } from "./BoardMainView.tsx";

export interface BoardAppProps extends BoardSessionOptions {
  readonly initialLocale?: Locale;
  readonly now?: () => number;
  readonly tickIntervalMs?: number;
  readonly onReload?: () => void;
}

const DEFAULT_TICK_INTERVAL_MS = 15_000;
const WIDE_VIEWPORT_QUERY = "(min-width: 1024px)";
const RELOAD_GUARD_KEY = "orca-board.version-reload-attempted";

function readIsWideViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") return window.matchMedia(WIDE_VIEWPORT_QUERY).matches;
  return window.innerWidth >= 1024;
}

function subscribeWideViewport(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("resize", onStoreChange);
  if (typeof window.matchMedia !== "function") {
    return () => { window.removeEventListener("resize", onStoreChange); };
  }
  const mql = window.matchMedia(WIDE_VIEWPORT_QUERY);
  mql.addEventListener("change", onStoreChange);
  return () => {
    window.removeEventListener("resize", onStoreChange);
    mql.removeEventListener("change", onStoreChange);
  };
}

function defaultReloadPage(): void {
  if (typeof window === "undefined") return;
  if (window.sessionStorage.getItem(RELOAD_GUARD_KEY) === "1") return;
  window.sessionStorage.setItem(RELOAD_GUARD_KEY, "1");
  window.location.reload();
}

interface BoardRuntimeProps {
  readonly locale: Locale; readonly onToggleLocale: () => void; readonly session: BoardSessionSetup;
  readonly now: () => number; readonly tickIntervalMs: number; readonly onReload: () => void;
}

function useBoardEffectsBundle(params: {
  readonly props: BoardRuntimeProps; readonly token: string | null; readonly setToken: (next: string | null) => void;
  readonly disconnectedSinceMs: number | null;
  readonly pendingAttempt: PendingCodeAttempt | null; readonly setPendingAttempt: (next: PendingCodeAttempt | null) => void;
  readonly setNowMs: (ms: number) => void; readonly triggerExchange: (code: string) => void;
  readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
}): void {
  const { props } = params;
  useCredentialHydrationEffect({
    session: props.session,
    hasToken: params.token !== null,
    hasPendingCode: params.pendingAttempt !== null,
    onTokenHydrated: params.setToken,
  });
  const nextAttemptIdRef = useRef<number>(props.session.initialAttempt !== null ? 2 : 1);
  useHashCodeListener(props.session.locationTarget, (nextCode) => {
    const attemptId = nextAttemptIdRef.current;
    nextAttemptIdRef.current += 1;
    params.setPendingAttempt({ code: nextCode, attemptId });
  });
  useCodeExchangeEffect(params.pendingAttempt, params.triggerExchange);
  useEventStreamEffect({
    token: params.token, session: props.session, now: props.now,
    onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
  });
  useClockTickEffect({
    active: params.token !== null, now: props.now, tickIntervalMs: props.tickIntervalMs, onTick: params.setNowMs,
  });
  useOfflineClockEffect({
    disconnectedSinceMs: params.disconnectedSinceMs, boardStore: props.session.boardStore,
    now: props.now, onTick: params.setNowMs,
  });
}

function createSelectionHandlers(params: {
  readonly markRead: (agent: AgentSummary) => void;
  readonly setSelection: (next: BoardSelection | null) => void;
  readonly onManualNavigate?: () => void;
}) {
  return {
    selectAgent: (agent: AgentSummary): void => {
      params.onManualNavigate?.();
      params.setSelection({ kind: "agent", agentId: agent.id });
      if (agent.status === "new_reply") params.markRead(agent);
    },
    selectAgentById: (agentId: AgentSummary["id"]): void => {
      params.onManualNavigate?.();
      params.setSelection({ kind: "agent", agentId });
    },
    selectTerminal: (terminal: PlainTerminalSummary): void => {
      params.onManualNavigate?.();
      params.setSelection({ kind: "terminal", terminalId: terminal.id });
    },
    clearSelection: (): void => {
      params.onManualNavigate?.();
      params.setSelection(null);
    },
  };
}

function useBoardRuntimeState(props: BoardRuntimeProps) {
  const [token, setToken] = useState<string | null>(props.session.initialToken);
  const [pendingAttempt, setPendingAttempt] = useState<PendingCodeAttempt | null>(props.session.initialAttempt);
  const [bannerError, setBannerError] = useState<BoardApiErrorCode | null>(null);
  const [versionMismatch, setVersionMismatch] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(() => props.now());
  const [selection, setSelection] = useState<BoardSelection | null>(null);
  const quotesController = useQuoteDrafts();
  const snapshot = useSyncExternalStore(
    (listener) => props.session.boardStore.subscribe(listener),
    () => props.session.boardStore.getSnapshot(),
  );
  const handleUnauthorized = (): void => {
    props.session.tokenHolder.set(null);
    props.session.credentialStore.clear();
    props.session.boardStore.clearAll();
    props.session.questionStore.clearAll();
    props.session.queryClient.clear();
    quotesController.clearAll();
    setSelection(null); setToken(null); setBannerError("UNAUTHORIZED");
  };
  const handleVersionMismatch = (): void => {
    setVersionMismatch(true); setBannerError("CONTRACT_VERSION_MISMATCH"); props.onReload();
  };
  const actionParams = {
    session: props.session, onTokenIssued: setToken,
    onCodeSettled: (): void => { setPendingAttempt(null); },
    onUnauthorized: handleUnauthorized, onVersionMismatch: handleVersionMismatch, onError: setBannerError,
  };
  const triggerExchange = useExchangeCodeAction(actionParams);
  const markRead = useMarkReadAction(actionParams);
  const renameAgent = useRenameAgentAction(actionParams);
  const pinTerminal = usePinTerminalAction(actionParams);
  const questionsController = useQuestionsController({
    token, questionsSyncTrigger: snapshot.questionsSyncTrigger,
    apiBundle: props.session.apiBundle, questionStore: props.session.questionStore,
    onUnauthorized: handleUnauthorized, onVersionMismatch: handleVersionMismatch,
  });
  const isDisconnected = snapshot.connectionState === "reconnecting" || snapshot.connectionState === "offline";
  const disconnectedSinceMs =
    token !== null && !versionMismatch && isDisconnected ? snapshot.disconnectedSinceMs : null;
  useBoardEffectsBundle({
    props, token, setToken, disconnectedSinceMs, pendingAttempt, setPendingAttempt, setNowMs,
    triggerExchange, onUnauthorized: handleUnauthorized, onVersionMismatch: handleVersionMismatch,
  });
  return {
    token, pendingAttempt, bannerError, setBannerError, versionMismatch,
    nowMs, snapshot, isDisconnected, disconnectedSinceMs, selection, setSelection,
    markRead, renameAgent, pinTerminal,
    questionsController, quotesController, handleUnauthorized, handleVersionMismatch,
  };
}

function usePinnedDefaultNavigation(state: ReturnType<typeof useBoardRuntimeState>) {
  const autoOpenNav = createSelectionHandlers({ markRead: state.markRead, setSelection: state.setSelection });
  const autoOpen = useAutoOpenFirstPinned({
    isAuthenticated: state.token !== null,
    hasSnapshot: state.snapshot.hasSnapshot,
    projects: state.snapshot.projects,
    hasSelection: state.selection !== null,
    onSelectAgent: autoOpenNav.selectAgent,
    onSelectTerminal: autoOpenNav.selectTerminal,
  });
  return createSelectionHandlers({
    markRead: state.markRead,
    setSelection: state.setSelection,
    onManualNavigate: autoOpen.markManualNavigation,
  });
}

function formatBoardDocumentTitle(locale: Locale, waitingCount: number): string {
  const title = t(locale, "board.page_title");
  return waitingCount > 0
    ? t(locale, "board.page_title_waiting", { count: waitingCount, title })
    : title;
}

function BoardRuntime(props: BoardRuntimeProps): ReactElement {
  const state = useBoardRuntimeState(props);
  const nav = usePinnedDefaultNavigation(state);
  const waitingTitleCount = state.token !== null ? state.snapshot.waitingAgentCount : 0;
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    document.title = formatBoardDocumentTitle(props.locale, waitingTitleCount);
  }, [props.locale, waitingTitleCount]);
  const isWideViewport = useSyncExternalStore(subscribeWideViewport, readIsWideViewport, () => false);
  const hasDetailOpen = state.token !== null && state.selection !== null;
  const hasSidebar = state.token !== null && state.snapshot.hasSnapshot && (state.snapshot.projects.length > 0 || state.selection !== null);
  const isSidebarHeader = isWideViewport && hasSidebar;
  const offlineDuration =
    state.disconnectedSinceMs !== null
      ? formatOfflineDuration(props.locale, state.disconnectedSinceMs, state.nowMs)
      : null;
  const headerNode = (
    <BoardHeader
      locale={props.locale} variant={isSidebarHeader ? "sidebar" : "topbar"} isAuthenticated={state.token !== null}
      connectionState={state.snapshot.connectionState}
      totalAgentCount={state.snapshot.totalAgentCount} waitingAgentCount={state.snapshot.waitingAgentCount}
      onToggleLocale={props.onToggleLocale}
    />
  );
  const alertsNode = (
    <BoardAlerts
      locale={props.locale} versionMismatch={state.versionMismatch} offlineDuration={offlineDuration}
      activeError={state.bannerError ?? (offlineDuration !== null ? null : state.snapshot.errorCode)}
      onDismissError={() => { state.setBannerError(null); props.session.boardStore.setError(null); }}
    />
  );

  return (
    <div className={`board-shell${hasDetailOpen ? " board-shell--detail-open" : ""}${state.isDisconnected ? " board-shell--offline" : ""}`}>
      {!isSidebarHeader ? headerNode : null}
      {!isSidebarHeader ? alertsNode : null}
      <main className="board-main">
        <BoardMainView
          locale={props.locale} apiBundle={props.session.apiBundle}
          ownerSendClient={props.session.ownerSendClient}
          conversationStreamAdapter={props.session.conversationStreamAdapter}
          terminalScreenStreamAdapter={props.session.terminalScreenStreamAdapter}
          questionsController={state.questionsController} quotesController={state.quotesController}
          isExchanging={state.token === null && state.pendingAttempt !== null}
          isAuthenticated={state.token !== null} versionMismatch={state.versionMismatch}
          isWideViewport={isWideViewport} sidebarHeader={isSidebarHeader ? headerNode : null}
          alertsNode={isSidebarHeader ? alertsNode : null}
          snapshot={state.snapshot} referenceNowMs={state.nowMs + state.snapshot.serverTimeOffsetMs}
          selection={state.selection}
          onSelectAgent={nav.selectAgent} onSelectAgentId={nav.selectAgentById}
          onMarkReadAgent={state.markRead}
          onRenameAgent={(agent, name) => state.renameAgent(agent.id, name)}
          onTogglePin={state.pinTerminal}
          onSelectTerminal={nav.selectTerminal} onClearSelection={nav.clearSelection}
          onUnauthorized={state.handleUnauthorized} onVersionMismatch={state.handleVersionMismatch}
        />
      </main>
    </div>
  );
}

export function BoardApp(props: BoardAppProps): ReactElement {
  const [locale, setLocale] = useState<Locale>(() => props.initialLocale ?? detectInitialLocale());
  const [session] = useState<BoardSessionSetup>(() => initBoardSession(props));

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.lang = locale;
  }, [locale]);

  const handleToggleLocale = (): void => {
    setLocale((prev) => {
      const next = toggleLocale(prev);
      persistLocale(next);
      return next;
    });
  };

  return (
    <QueryClientProvider client={session.queryClient}>
      <BoardRuntime
        locale={locale} onToggleLocale={handleToggleLocale} session={session}
        now={props.now ?? Date.now} tickIntervalMs={props.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS}
        onReload={props.onReload ?? defaultReloadPage}
      />
    </QueryClientProvider>
  );
}
