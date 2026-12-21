import type { AgentId, AgentSummary, ProjectGroup } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { useCallback, useState, type ReactElement } from "react";
import type { BoardStore, BoardStoreSnapshot } from "../agents/state/board-store.ts";
import type { PairingDeviceEnvironment } from "../pairing/exchange/device-environment.ts";
import type { LocationHistoryLike } from "../pairing/shell/auth.ts";
import type { BoardApiClientBundle } from "../shared/api/api-client.ts";
import { PageAlertStack } from "./PageAlertStack.tsx";
import {
  readInitialAlertNavigationTarget,
  useAlertNavigationEffects,
} from "./use-alert-navigation.ts";
import { useBoardPushController, type BoardPushController } from "./use-board-push-controller.ts";

export interface UseBoardRuntimeAlertsParams {
  readonly locale: Locale;
  readonly token: string | null;
  readonly snapshot: BoardStoreSnapshot;
  readonly apiBaseUrl: string;
  readonly apiBundle: BoardApiClientBundle;
  readonly boardStore: BoardStore;
  readonly deviceEnvironment: PairingDeviceEnvironment;
  readonly locationTarget: LocationHistoryLike | undefined;
  readonly onClearMainPage: () => void;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onSelectAgentById: (agentId: AgentId) => void;
}

export interface BoardRuntimeAlertsResult {
  readonly hasInitialAlertTarget: boolean;
  readonly pageAlertStackNode: ReactElement | null;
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

function renderPageAlertStack(params: {
  readonly isAuthenticated: boolean;
  readonly locale: Locale;
  readonly snapshot: BoardStoreSnapshot;
  readonly boardStore: BoardStore;
  readonly pushController: BoardPushController;
  readonly openAgentById: (agentId: AgentId) => void;
}): ReactElement | null {
  if (!params.isAuthenticated) return null;
  return (
    <PageAlertStack
      locale={params.locale}
      pageAlerts={params.snapshot.pageAlerts}
      pushDeliveryAlerts={params.snapshot.pushDeliveryAlerts}
      showEnablePushPrompt={params.pushController.showEnablePushPrompt}
      showDeniedPushHint={params.pushController.showDeniedPushHint}
      canReenableOnThisDevice={params.pushController.canReenableOnThisDevice}
      onOpenAlertAgent={(agentId, alertId) => {
        params.boardStore.dismissPageAlert(alertId);
        params.openAgentById(agentId);
      }}
      onDismissPageAlert={(alertId) => { params.boardStore.dismissPageAlert(alertId); }}
      onDismissPushDeliveryAlert={(deviceId) => { params.boardStore.dismissPushDeliveryAlert(deviceId); }}
      onRequestPushPermission={params.pushController.requestPushPermission}
    />
  );
}

export function useBoardRuntimeAlerts(
  params: UseBoardRuntimeAlertsParams,
): BoardRuntimeAlertsResult {
  const {
    locale, token, snapshot, apiBaseUrl, apiBundle, boardStore,
    deviceEnvironment, locationTarget, onClearMainPage, onSelectAgent, onSelectAgentById,
  } = params;
  const [initialTarget] = useState(() =>
    readInitialAlertNavigationTarget(locationTarget, apiBaseUrl),
  );
  const isAuthenticated = token !== null;

  const openAgentById = useCallback(
    (agentId: AgentId): void => {
      onClearMainPage();
      const matched = findAgentById(boardStore.getSnapshot().projects, agentId);
      if (matched !== null) onSelectAgent(matched);
      else onSelectAgentById(agentId);
    },
    [boardStore, onClearMainPage, onSelectAgent, onSelectAgentById],
  );

  useAlertNavigationEffects({
    isAuthenticated, hasSnapshot: snapshot.hasSnapshot, initialTarget, locationTarget,
    onNavigateTarget: (target) => { openAgentById(target.agentId); },
  });

  const pushController = useBoardPushController({
    token, hasSnapshot: snapshot.hasSnapshot, unhandledAgentCount: snapshot.unhandledAgentCount,
    latestVapidRotation: snapshot.latestVapidRotation, deviceEnvironment, apiBundle, boardStore,
  });

  return {
    hasInitialAlertTarget: initialTarget !== null,
    pageAlertStackNode: renderPageAlertStack({
      isAuthenticated, locale, snapshot, boardStore, pushController, openAgentById,
    }),
  };
}
