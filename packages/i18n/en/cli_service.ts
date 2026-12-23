import { defineTranslation } from "../src/types.ts";
import type { zhCnCliService } from "../zh-CN/cli_service.ts";

export const enCliService = defineTranslation<typeof zhCnCliService>()({
  "cli_service.doctor_scheduling_ok": "Service scheduling priority OK (ProcessType={processType})",
  "cli_service.doctor_scheduling_not_interactive": "Service scheduling ProcessType is {processType} (expected {expected}); run orca service restart to update and reload.",
  "cli_service.doctor_scheduling_missing": "Service plist is missing ProcessType (expected {expected}); run orca service restart to add it and reload.",
  "cli_service.doctor_scheduling_reload_needed": "Service plist ProcessType is {expected}, but running spawn type is still {spawnType}; run orca service restart to apply.",
  "cli_service.doctor_scheduling_query_failed": "Service plist ProcessType is {expected}, but querying running spawn type failed ({detail}); check launchctl or run orca service status.",
  "cli_service.doctor_tm_exclusion_ok": "Time Machine excludes worktree parent directories ({count})",
  "cli_service.doctor_tm_exclusion_warn": "Worktree parent directories not excluded from Time Machine: {dirs}",
  "cli_service.doctor_tm_exclusion_hint": "Run: {commands}",
  "cli_service.hint_tailscale_not_installed": "Background service is running, but the tailscale command was not found in the service PATH (or the default macOS Tailscale App path), so this machine's ts.net hostname is not yet recognized (Tailscale requests will return 403). Install Tailscale or set [tailscale].bin in your configuration (or set ORCA_TAILSCALE_BIN and re-run orca service install), and verify with orca tailscale check.",
  "cli_service.hint_tailscale_not_running": "Background service is running, but Tailscale is not currently running, so this machine's ts.net hostname is not yet recognized (Tailscale requests will return 403). Run tailscale up to connect (the service refreshes automatically) and verify with orca tailscale check.",
  "cli_service.hint_tailscale_invalid_json": "Background service is running, but tailscale status --json did not return valid JSON (for example, the configured binary did not run in CLI mode), so this machine's ts.net hostname cannot be recognized. Check [tailscale].bin in your configuration or ORCA_TAILSCALE_BIN, and run orca tailscale check to diagnose.",
  "cli_service.hint_tailscale_missing_dns_name": "Background service is running, but Tailscale did not return Self.DNSName, so this machine's ts.net hostname is not yet recognized (Tailscale requests will return 403). Check MagicDNS and your Tailscale login state, and run orca tailscale check to diagnose.",
  "cli_service.hint_tailscale_unavailable": "Background service is running, but could not identify this machine's ts.net hostname from Tailscale yet (Tailscale requests may return 403). Run orca tailscale check to inspect Tailscale status and your [tailscale].bin / ORCA_TAILSCALE_BIN configuration.",
});
