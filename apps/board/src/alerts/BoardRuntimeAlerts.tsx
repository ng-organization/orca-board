import type { AgentId, AgentSummary, ProjectGroup } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { useCallback, useMemo, useState, type ReactElement } from "react";
import type { MainStagePage } from "../agents/sidebar/MainStageSubpage.tsx";
import type { WorkspaceSelection } from "../agents/sidebar/use-sidebar-workspace.ts";
import type { BoardStore, BoardStoreSnapshot } from "../agents/state/board-store.ts";
import type { PairingDeviceEnvironment } from "../pairing/exchange/device-environment.ts";
import type { LocationHistoryLike } from "../pairing/shell/auth.ts";
import type { BoardApiClientBundle } from "../shared/api/api-client.ts";
import { discardHeldTerminalComposition } from "../terminals/input/TerminalInputProxy.tsx";
import { PageAlertStack } from "./PageAlertStack.tsx";
import {
  EMPTY_DISMISSED_SNAPSHOT,
  buildPageAlertSummary,
  collectOtherAttentionItems,
  createDismissedSnapshot,
  isNarrowOverviewPage,
  reconcileDismissedSnapshot,
  resolveCurrentVisibleAgentId,
  type PageAlertDismissedSnapshot,
  type PageAlertSummaryModel,
} from "./page-alert-summary.ts";
import { questionFocus, useQuestionFocusEndsOnLeave } from "./question-focus.ts";
import { resolveServiceWorkerVersionForReport } from "./service-worker-bridge.ts";
import {
  readInitialAlertNavigationTarget,
  readInitialOverviewAlertLanding,
  useAlertNavigationEffects,
  type AlertNavigationRoute,
} from "./use-alert-navigation.ts";
import { useBoardPushController, type BoardPushController } from "./use-board-push-controller.ts";

export interface UseBoardRuntimeAlertsParams {
  readonly locale: Locale;
  readonly token: string | null;
  readonly snapshot: BoardStoreSnapshot;
  readonly isWideViewport: boolean;
  readonly activeMainPage: MainStagePage | null;
  readonly selection: WorkspaceSelection | null;
  readonly apiBaseUrl: string;
  readonly apiBundle: BoardApiClientBundle;
  readonly boardStore: BoardStore;
  readonly deviceEnvironment: PairingDeviceEnvironment;
  readonly locationTarget: LocationHistoryLike | undefined;
  readonly onClearMainPage: () => void;
  readonly onOverviewAlertLanding?: (() => void) | undefined;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onSelectAgentById: (agentId: AgentId) => void;
}

export interface BoardRuntimeAlertsResult {
  readonly hasInitialAlertTarget: boolean;
  readonly waitForAlertPickup: boolean;
  readonly pageAlertStackNode: ReactElement | null;
}

function isManualTerminalOpen(): boolean {
  return (
    typeof document !== "undefined" &&
    document.querySelector('[data-testid="conversation-view"] [data-testid="conversation-subpage-back"]') !== null
  );
}

function findAgentById(
  projects: readonly ProjectGroup[],
  agentId: AgentId,
): AgentSummary | null {
  for (const group of projects) {
    for (const agent of group.agents) {
      if (agent.id === agentId) return agent;
    }
  }
  return null;
}

function usePageAlertSummaryController(
  isAuthenticated: boolean,
  projects: readonly ProjectGroup[],
  currentVisibleAgentId: AgentId | null,
  suppressSummary: boolean,
): {
  readonly summary: PageAlertSummaryModel | null;
  readonly dismissSummary: () => void;
} {
  const [dismissed, setDismissed] = useState<PageAlertDismissedSnapshot>(EMPTY_DISMISSED_SNAPSHOT);
  const otherItems = useMemo(
    () => (isAuthenticated ? collectOtherAttentionItems(projects, currentVisibleAgentId) : []),
    [currentVisibleAgentId, isAuthenticated, projects],
  );
  const effectiveDismissed = isAuthenticated
    ? reconcileDismissedSnapshot(dismissed, projects, otherItems)
    : EMPTY_DISMISSED_SNAPSHOT;
  if (effectiveDismissed !== dismissed) {
    setDismissed(effectiveDismissed);
  }
  const summary = useMemo(
    () => (isAuthenticated && !suppressSummary ? buildPageAlertSummary(otherItems, effectiveDismissed) : null),
    [effectiveDismissed, isAuthenticated, otherItems, suppressSummary],
  );
  const dismissSummary = useCallback((): void => {
    setDismissed(createDismissedSnapshot(otherItems));
  }, [otherItems]);
  return { summary, dismissSummary };
}

function renderPageAlertStack(params: {
  readonly isAuthenticated: boolean;
  readonly locale: Locale;
  readonly summary: PageAlertSummaryModel | null;
  readonly snapshot: BoardStoreSnapshot;
  readonly boardStore: BoardStore;
  readonly pushController: BoardPushController;
  readonly openAgentById: (agentId: AgentId) => void;
  readonly dismissSummary: () => void;
}): ReactElement | null {
  if (!params.isAuthenticated) return null;
  return (
    <PageAlertStack
      locale={params.locale}
      summary={params.summary}
      pushDeliveryAlerts={params.snapshot.pushDeliveryAlerts}
      showEnablePushPrompt={params.pushController.showEnablePushPrompt}
      showDeniedPushHint={params.pushController.showDeniedPushHint}
      canReenableOnThisDevice={params.pushController.canReenableOnThisDevice}
      onOpenAlertAgent={params.openAgentById}
      onDismissSummary={params.dismissSummary}
      onDismissPushDeliveryAlert={(deviceId) => { params.boardStore.dismissPushDeliveryAlert(deviceId); }}
      onRequestPushPermission={params.pushController.requestPushPermission}
    />
  );
}

function dispatchAlertOpenedReport(
  apiBundle: BoardApiClientBundle,
  agentId: AgentId,
  route: AlertNavigationRoute,
): void {
  resolveServiceWorkerVersionForReport()
    .then((swVersion) =>
      apiBundle.client.alerts.reportOpened({ agentId, route, swVersion }),
    )
    .catch((err: unknown) => ({
      ok: false as const,
      reason: err instanceof Error ? err.message : String(err),
    }));
}

export function useBoardRuntimeAlerts(
  params: UseBoardRuntimeAlertsParams,
): BoardRuntimeAlertsResult {
  const {
    locale, token, snapshot, isWideViewport, activeMainPage, selection, apiBaseUrl, apiBundle, boardStore,
    deviceEnvironment, locationTarget, onClearMainPage, onOverviewAlertLanding, onSelectAgent, onSelectAgentById,
  } = params;
  const [initialTarget] = useState(() =>
    readInitialAlertNavigationTarget(locationTarget, apiBaseUrl),
  );
  const [initialOverviewLanding] = useState<boolean>(() =>
    readInitialOverviewAlertLanding(locationTarget),
  );
  const [initialPickupSettled, setInitialPickupSettled] = useState<boolean>(
    () => initialTarget !== null || initialOverviewLanding || typeof globalThis.caches === "undefined",
  );
  const handleInitialPickupSettled = useCallback((): void => { setInitialPickupSettled(true); }, []);
  const isAuthenticated = token !== null;
  const currentVisibleAgentId = resolveCurrentVisibleAgentId({ activeMainPage, selection });
  const suppressSummary = isNarrowOverviewPage({ isWideViewport, activeMainPage, selection });
  const { summary, dismissSummary } = usePageAlertSummaryController(
    isAuthenticated,
    snapshot.projects,
    currentVisibleAgentId,
    suppressSummary,
  );

  const openAgentById = useCallback(
    (agentId: AgentId): void => {
      if (agentId !== currentVisibleAgentId) discardHeldTerminalComposition();
      onClearMainPage();
      const matched = findAgentById(boardStore.getSnapshot().projects, agentId);
      if (matched !== null) onSelectAgent(matched);
      else onSelectAgentById(agentId);
    },
    [boardStore, currentVisibleAgentId, onClearMainPage, onSelectAgent, onSelectAgentById],
  );

  useQuestionFocusEndsOnLeave(currentVisibleAgentId);
  useAlertNavigationEffects({
    isAuthenticated,
    hasSnapshot: snapshot.hasSnapshot,
    initialTarget,
    initialOverviewLanding,
    locationTarget,
    apiBaseUrl,
    onOverviewAlertLanding,
    onInitialPickupSettled: handleInitialPickupSettled,
    onNavigateTarget: (target, route) => {
      // Discard before followAlert triggers showLatest and leaves manual terminal mode.
      if (target.agentId !== currentVisibleAgentId || (target.focus === "waiting" && isManualTerminalOpen())) {
        discardHeldTerminalComposition();
      }
      questionFocus.followAlert(target);
      openAgentById(target.agentId);
      dispatchAlertOpenedReport(apiBundle, target.agentId, route);
    },
  });

  const pushController = useBoardPushController({
    token, hasSnapshot: snapshot.hasSnapshot, unhandledAgentCount: snapshot.unhandledAgentCount,
    latestVapidRotation: snapshot.latestVapidRotation, deviceEnvironment, apiBundle, boardStore,
  });

  const hasInitialLanding = initialTarget !== null || initialOverviewLanding;
  const waitForAlertPickup = !hasInitialLanding && typeof globalThis.caches !== "undefined" && !initialPickupSettled;
  return {
    hasInitialAlertTarget: hasInitialLanding,
    waitForAlertPickup,
    pageAlertStackNode: renderPageAlertStack({
      isAuthenticated, locale, summary, snapshot, boardStore, pushController, openAgentById, dismissSummary,
    }),
  };
}
