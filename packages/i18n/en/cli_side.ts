import { defineTranslation } from "../src/types.ts";
import type { zhCnCliSide } from "../zh-CN/cli_side.ts";

export const enCliSide = defineTranslation<typeof zhCnCliSide>()({
  "cli_side.help.command.side": "Side task commands (wait)",
  "cli_side.help.command.wait": "Wait for a side task conclusion file to update with its end marker",
  "cli_side.help.option_file": "Path to the conclusion file (also accepted as a positional argument)",
  "cli_side.help.option_marker": "End marker expected on the last non-empty line (default: {marker})",
  "cli_side.help.option_timeout_seconds": "Maximum wait duration in seconds (default: {timeoutSeconds})",
  "cli_side.help.option_poll_ms": "Polling interval in milliseconds (default: {pollMs})",
  "cli_side.help.option_terminal_id": "Associated side terminal identifier (fails fast if the terminal stops before completion)",
  "cli_side.help.option_since_ms": "Only accept files modified at or after this timestamp in milliseconds (default: wait start time)",
  "cli_side.error.wait_timeout": "Timed out after {timeoutSeconds}s waiting for conclusion file {filePath} to update with marker {marker}.",
  "cli_side.error.wait_stopped_incomplete": "Associated side terminal ({terminalId}) stopped before conclusion file {filePath} was updated with marker {marker}.",
  "cli_side.error.wait_read_failed": "Cannot read conclusion file {filePath} (filesystem error: {fsErrorCode}).",
});
