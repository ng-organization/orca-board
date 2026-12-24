/**
 * English help text for the patrol commands (orca watchdog).
 */
export const enCliWatchdog = {
  "cli_watchdog.help.command.status": "Show whether the patrol is running, its last scan time, and terminals covered",
  "cli_watchdog.help.command.inspect": "Check whether each AI is stuck, with evidence and the action to take",
  "cli_watchdog.help.command.feedback": "Report whether a stuck alert was real or a false positive",
  "cli_watchdog.help.command.stats": "Summarize real and false stuck alerts and the false positive rate",
} as const;
