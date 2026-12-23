export type BottomNavEntry = "conversations" | "overview" | "issues" | "ci" | "quota" | "devices" | "roles";
/** phone：对话、总览、工单、更多，图标在上字在下；desktop：总览、工单、更多，图标在字左边。 */
export type BottomNavLayout = "phone" | "desktop";

/** 「更多」里各页的打开动作。可不传的那个，不传就完全不出现。 */
export interface MoreMenuHandlers {
  readonly onOpenCi: () => void;
  readonly onOpenQuota: () => void;
  readonly onOpenDevices: () => void;
  readonly onOpenRoles?: (() => void) | undefined;
}

export interface BottomNavHandlers extends MoreMenuHandlers {
  readonly onOpenConversations: () => void;
  readonly onOpenOverview?: (() => void) | undefined;
  readonly onOpenIssues: () => void;
}

export function isMoreMenuEntry(entry: BottomNavEntry | null): boolean {
  return entry === "ci" || entry === "quota" || entry === "devices" || entry === "roles";
}
