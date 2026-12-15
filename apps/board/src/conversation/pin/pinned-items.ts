import type {
  AgentSummary,
  PlainTerminalSummary,
  ProjectGroup,
  TerminalId,
} from "@orca-board/contract";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

export type PinnedBoardItem =
  | {
      readonly kind: "agent";
      readonly terminalId: TerminalId;
      readonly pinnedAt: string;
      readonly agent: AgentSummary;
    }
  | {
      readonly kind: "terminal";
      readonly terminalId: TerminalId;
      readonly pinnedAt: string;
      readonly terminal: PlainTerminalSummary;
    };

function comparePinnedItems(a: PinnedBoardItem, b: PinnedBoardItem): number {
  const timeDiff = Date.parse(a.pinnedAt) - Date.parse(b.pinnedAt);
  if (Number.isFinite(timeDiff) && timeDiff !== 0) {
    return timeDiff;
  }
  if (a.pinnedAt !== b.pinnedAt) {
    return a.pinnedAt < b.pinnedAt ? -1 : 1;
  }
  return a.terminalId < b.terminalId ? -1 : a.terminalId > b.terminalId ? 1 : 0;
}

export function collectPinnedItems(
  projects: readonly ProjectGroup[],
): readonly PinnedBoardItem[] {
  const items: PinnedBoardItem[] = [];
  for (const group of projects) {
    for (const agent of group.agents) {
      if (agent.pinnedAt !== undefined) {
        items.push({
          kind: "agent",
          terminalId: agent.terminalId,
          pinnedAt: agent.pinnedAt,
          agent,
        });
      }
    }
    for (const terminal of group.terminals ?? []) {
      if (terminal.pinnedAt !== undefined) {
        items.push({
          kind: "terminal",
          terminalId: terminal.id,
          pinnedAt: terminal.pinnedAt,
          terminal,
        });
      }
    }
  }
  items.sort(comparePinnedItems);
  return items;
}

interface AutoOpenFirstPinnedParams {
  readonly isAuthenticated: boolean;
  readonly hasSnapshot: boolean;
  readonly projects: readonly ProjectGroup[];
  readonly hasSelection: boolean;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void;
}

interface AutoOpenFirstPinnedControls {
  readonly markManualNavigation: () => void;
  readonly resetAutoOpen: () => void;
}

export function useAutoOpenFirstPinned(
  params: AutoOpenFirstPinnedParams,
): AutoOpenFirstPinnedControls {
  const consumedRef = useRef(false);
  const callbacksRef = useRef({
    onSelectAgent: params.onSelectAgent,
    onSelectTerminal: params.onSelectTerminal,
  });

  useEffect(() => {
    callbacksRef.current = {
      onSelectAgent: params.onSelectAgent,
      onSelectTerminal: params.onSelectTerminal,
    };
  });

  useLayoutEffect(() => {
    if (!params.isAuthenticated) {
      consumedRef.current = false;
      return;
    }
    if (!params.hasSnapshot || consumedRef.current) {
      return;
    }
    consumedRef.current = true;
    if (params.hasSelection) {
      return;
    }
    const first = collectPinnedItems(params.projects)[0];
    if (first === undefined) {
      return;
    }
    if (first.kind === "agent") {
      callbacksRef.current.onSelectAgent(first.agent);
    } else {
      callbacksRef.current.onSelectTerminal(first.terminal);
    }
  }, [
    params.hasSelection,
    params.hasSnapshot,
    params.isAuthenticated,
    params.projects,
  ]);

  const markManualNavigation = useCallback((): void => {
    consumedRef.current = true;
  }, []);

  const resetAutoOpen = useCallback((): void => {
    consumedRef.current = false;
  }, []);

  return { markManualNavigation, resetAutoOpen };
}
