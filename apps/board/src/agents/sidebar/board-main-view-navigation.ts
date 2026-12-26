import type { SidebarRecentErrorsEntry } from "../shell/SidebarHeader.tsx";
import type { SidebarChromeNavHandlers } from "./BoardSidebarChrome.tsx";
import type { MainStagePage } from "./MainStageSubpage.tsx";

export interface BoardNavigationInput {
  readonly isWideViewport: boolean;
  readonly activeMainPage: MainStagePage | null;
  readonly onOpenMainPage: (page: MainStagePage) => void;
  readonly onCloseMainPage: () => void;
  readonly onClearSelection: () => void;
}

/** 底栏和「更多」里每个按钮去哪。resetTransientOverlays 先收起抽屉、关掉工单详情。 */
export function createBoardNavHandlers(
  input: BoardNavigationInput,
  resetTransientOverlays: () => void,
  headerRecentErrors: SidebarRecentErrorsEntry | undefined,
): SidebarChromeNavHandlers {
  const openPage = (page: MainStagePage): void => {
    resetTransientOverlays();
    // 电脑上再点一次亮着的按钮会收起那一页；手机上留在那一页。
    if (input.isWideViewport || input.activeMainPage !== page) input.onOpenMainPage(page);
  };
  return {
    onOpenConversations: () => { resetTransientOverlays(); input.onCloseMainPage(); input.onClearSelection(); },
    onOpenOverview: () => { openPage("overview"); },
    onOpenIssues: () => { openPage("issues"); },
    onOpenCi: () => { openPage("ci"); },
    onOpenQuota: () => { openPage("quota"); },
    onOpenDevices: () => { openPage("devices"); },
    headerRecentErrors,
  };
}
