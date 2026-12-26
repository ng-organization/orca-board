import type { AgentId, ProjectGroup } from "@orca-board/contract";
import type { LocalizedText } from "@orca-board/i18n";
import { createContext, use } from "react";

export interface MobileDrawerController {
  readonly hasOtherWaitingAgent: boolean;
  readonly isDisconnected: boolean;
  readonly onOpenDrawer: () => void;
}

export const MobileDrawerContext = createContext<MobileDrawerController | null>(null);

type MobileDrawerAlertOpener = (trigger?: HTMLElement | null) => void;

export const AlertMobileDrawerContext = createContext<MobileDrawerAlertOpener | null>(null);

export interface OverviewWaitingBadge {
  readonly text: LocalizedText;
  readonly isLit: boolean;
}

export const OverviewWaitingCountContext = createContext<OverviewWaitingBadge | null>(null);

export function useMobileDrawerController(): MobileDrawerController | null {
  return use(MobileDrawerContext);
}

export function useAlertMobileDrawerOpener(): MobileDrawerAlertOpener | null {
  return use(AlertMobileDrawerContext);
}

export function useOverviewWaitingCount(): OverviewWaitingBadge | null {
  return use(OverviewWaitingCountContext);
}

export function hasWaitingAgentOtherThan(
  projects: readonly ProjectGroup[],
  currentAgentId: AgentId | null,
): boolean {
  for (const group of projects) {
    for (const agent of group.agents) {
      if (agent.status === "waiting" && agent.id !== currentAgentId) {
        return true
      }
    }
  }
  return false;
}
