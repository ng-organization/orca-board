import type { AgentId, ProjectGroup } from "@orca-board/contract";
import { createContext, use } from "react";

export interface MobileDrawerController {
  readonly hasOtherWaitingAgent: boolean;
  readonly isDisconnected: boolean;
  readonly onOpenDrawer: () => void;
}

export const MobileDrawerContext = createContext<MobileDrawerController | null>(null);

export function useMobileDrawerController(): MobileDrawerController | null {
  return use(MobileDrawerContext);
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
