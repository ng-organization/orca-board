import { defineTranslation } from "../src/types.ts";
import type { zhCnShellRecovery } from "../zh-CN/shell_recovery.ts";

export const enShellRecovery = defineTranslation<typeof zhCnShellRecovery>()({
  "shell_recovery.slow_boot_heading": "Loading board…",
  "shell_recovery.slow_boot_body": "The connection is slow and page assets are still downloading. Please wait.",
  "shell_recovery.boot_heading": "Board failed to load",
  "shell_recovery.boot_body": "The server may be updating or temporarily unavailable. Reloading keeps your pairing credential.",
  "shell_recovery.unreachable_heading": "Cannot reach computer",
  "shell_recovery.unreachable_tailscale_hint": "Check whether Tailscale is connected on your phone",
  "shell_recovery.unreachable_boot_body": "{hint}, then reload. Reloading keeps your pairing credential.",
  "shell_recovery.unreachable_sw_body": "{hint}, then reload.",
  "shell_recovery.sw_heading": "Board is unavailable",
  "shell_recovery.sw_body": "Unable to load the latest board shell right now. Please try again shortly.",
  "shell_recovery.forbidden_title": "Unable to open orca-board",
  "shell_recovery.forbidden_heading": "Unable to open board",
  "shell_recovery.forbidden_body": "This address is not currently accepted by the server. If an upgrade or network switch just happened, please try again shortly.",
  "shell_recovery.unavailable_title": "orca-board is starting up",
  "shell_recovery.unavailable_heading": "Server is starting up",
  "shell_recovery.unavailable_body": "The service is temporarily unavailable. Please try again in a few seconds.",
  "shell_recovery.reload_action": "Reload",
  "shell_recovery.push_fallback_body": "Open board to check the latest status",
});
