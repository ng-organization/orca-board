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
});
