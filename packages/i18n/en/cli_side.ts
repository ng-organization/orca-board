import { defineTranslation } from "../src/types.ts";
import type { zhCnCliSide } from "../zh-CN/cli_side.ts";

export const enCliSide = defineTranslation<typeof zhCnCliSide>()({
  "cli_side.help.command.side": "Side task commands (wait)",
  "cli_side.help.command.wait": "Wait for a side task conclusion file to update with its end marker",
  "cli_side.help.command.start": "Start a one-off side task (research, independent review, prototype) and print the conclusion file path for wait",
  "cli_side.help.start.option_role": "Side role ID (required; must be a layer-1 side role in the orchestration table)",
  "cli_side.help.start.option_purpose": "One-line purpose (required)",
  "cli_side.help.start.option_prompt": "Full task instructions for the side task (required)",
  "cli_side.help.start.option_project_id": "Related project ID",
  "cli_side.help.start.option_output_file": "Conclusion file path (default: under the data directory)",
  "cli_side.help.start.option_cwd": "Directory the side task runs in (default: an isolated directory under the data directory)",
  "cli_side.help.start.option_machine": "Machine to start on (default: the AI program's default machine)",
  "cli_side.help.start.option_author_role": "Role that wrote the content under review, used for the different-vendor check",
  "cli_side.help.start.option_author_vendor": "Vendor that wrote the content under review, used for the different-vendor check",
  "cli_side.help.start.option_marker": "End marker for the conclusion (default: REVIEW-DONE)",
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
