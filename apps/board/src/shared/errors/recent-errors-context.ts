import type { RecentErrorId } from "@orca-board/contract";
import { createContext, use } from "react";

export interface RecentErrorsNavigation {
  readonly openRecentErrors: (highlightErrorId?: RecentErrorId | null) => void;
  readonly notifyRecentError: (errorId: RecentErrorId) => void;
}

export const RecentErrorsNavigationContext = createContext<RecentErrorsNavigation | null>(null);

export function useRecentErrorsNavigation(): RecentErrorsNavigation | null {
  return use(RecentErrorsNavigationContext);
}
