import type { RecentErrorId } from "@orca-board/contract";
import { useCallback, useMemo, useState } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { RecentErrorsNavigation } from "../../shared/errors/recent-errors-context.ts";
import type { SidebarRecentErrorsEntry } from "../shell/SidebarHeader.tsx";
import { useRecentErrorCount } from "./use-recent-errors.ts";

export interface RecentErrorsViewModel {
  readonly count: number;
  readonly highlightedErrorId: RecentErrorId | null;
  readonly refreshNonce: number;
  readonly onCountChange: (count: number) => void;
  readonly onNotifyErrorId: (errorId: RecentErrorId) => void;
  readonly onOpenRecentErrors: (highlightId?: RecentErrorId | null) => void;
}

export interface RecentErrorsBoardController {
  readonly viewModel: RecentErrorsViewModel;
  readonly clearHighlight: () => void;
  readonly reset: () => void;
}

export function useRecentErrorsBoardState(params: {
  readonly enabled: boolean;
  readonly apiBundle: BoardApiClientBundle;
  readonly onManualNavigate: () => void;
  readonly onSelectRecentErrorsPage: () => void;
  readonly onToggleRecentErrorsPage: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): RecentErrorsBoardController {
  const { enabled, apiBundle, onManualNavigate, onSelectRecentErrorsPage, onToggleRecentErrorsPage, onUnauthorized, onVersionMismatch } = params;
  const [highlightedErrorId, setHighlightedErrorId] = useState<RecentErrorId | null>(null);
  const [refreshNonce, setRefreshNonce] = useState<number>(0);
  const badge = useRecentErrorCount({ enabled, apiBundle, onUnauthorized, onVersionMismatch });

  const onOpenRecentErrors = useCallback(
    (highlightId?: RecentErrorId | null): void => {
      onManualNavigate();
      if (highlightId !== undefined && highlightId !== null) {
        setHighlightedErrorId(highlightId);
        setRefreshNonce((n) => n + 1);
        onSelectRecentErrorsPage();
      } else {
        setHighlightedErrorId(null);
        onToggleRecentErrorsPage();
      }
    },
    [onManualNavigate, onSelectRecentErrorsPage, onToggleRecentErrorsPage],
  );

  const clearHighlight = useCallback((): void => {
    setHighlightedErrorId(null);
  }, []);

  const reset = useCallback((): void => {
    setHighlightedErrorId(null);
    setRefreshNonce(0);
    badge.resetCount();
  }, [badge]);

  const viewModel = useMemo<RecentErrorsViewModel>(
    () => ({
      count: badge.count,
      highlightedErrorId,
      refreshNonce,
      onCountChange: badge.syncCount,
      onNotifyErrorId: badge.notifyErrorId,
      onOpenRecentErrors,
    }),
    [badge.count, badge.notifyErrorId, badge.syncCount, highlightedErrorId, onOpenRecentErrors, refreshNonce],
  );

  return { viewModel, clearHighlight, reset };
}

export function useScopedRecentErrorsNav(params: {
  readonly isAuthenticated: boolean;
  readonly isRecentErrorsActive: boolean;
  readonly recentErrors: RecentErrorsViewModel | undefined;
  readonly onBeforeNavigate: () => void;
}): {
  readonly contextValue: RecentErrorsNavigation | null;
  readonly headerEntry: SidebarRecentErrorsEntry | undefined;
} {
  const { isAuthenticated, isRecentErrorsActive, recentErrors, onBeforeNavigate } = params;
  const openRecentErrors = useCallback(
    (highlightId?: RecentErrorId | null): void => {
      onBeforeNavigate();
      recentErrors?.onOpenRecentErrors(highlightId);
    },
    [onBeforeNavigate, recentErrors],
  );
  const contextValue = useMemo<RecentErrorsNavigation | null>(() => {
    if (!isAuthenticated || recentErrors === undefined) return null;
    return { openRecentErrors, notifyRecentError: recentErrors.onNotifyErrorId };
  }, [isAuthenticated, openRecentErrors, recentErrors]);
  const headerEntry = useMemo<SidebarRecentErrorsEntry | undefined>(() => {
    if (recentErrors === undefined) return undefined;
    return {
      count: recentErrors.count,
      active: isRecentErrorsActive,
      onOpen: (): void => { openRecentErrors(); },
    };
  }, [isRecentErrorsActive, openRecentErrors, recentErrors]);
  return { contextValue, headerEntry };
}
