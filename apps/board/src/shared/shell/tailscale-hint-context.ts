import { createContext, use } from "react";

/** True while the top offline notice already displays `shell_recovery.unreachable_tailscale_hint`. */
export const OfflineNoticeTailscaleHintContext = createContext<boolean>(false);

export function useOfflineNoticeShowsTailscaleHint(): boolean {
  return use(OfflineNoticeTailscaleHintContext);
}
