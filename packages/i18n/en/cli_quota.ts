import { defineTranslation } from "../src/types.ts";
import type { zhCnCliQuota } from "../zh-CN/cli_quota.ts";

export const enCliQuota = defineTranslation<typeof zhCnCliQuota>()({
  "cli_quota.setup_configured": "{provider} quota query command configured in {file}",
  "cli_quota.setup_preserved": "{provider}: kept existing quota query command",
  "cli_quota.setup_write_skipped": "Detected {provider} quota tool ({toolName}), but could not write {file} automatically",
  "cli_quota.setup_write_skipped_hint": "Set quota_command under [providers.{providerKey}] in {file} manually.",
  "cli_quota.setup_missing_tool": "{provider} quota tool ({toolName}) not found; install with: {installCommand}",
  "cli_quota.setup_missing_tool_hint": "Run orca setup after installing, then refresh the quota view.",
  "cli_quota.no_public_tool": "{provider} quota: no public query tool available yet",
  "cli_quota.doctor_configured_ok": "{provider} quota query command is configured and executable",
  "cli_quota.doctor_configured_missing_with_install": "{provider} quota query command is configured, but the executable was not found; run {installCommand} to install {toolName}.",
  "cli_quota.doctor_configured_missing": "{provider} quota query command is configured, but the executable was not found",
  "cli_quota.doctor_detected_unconfigured": "Detected {provider} quota tool ({toolName}), but not configured in {file} yet; run orca setup to write it.",
  "cli_quota.doctor_missing_tool": "{provider} quota tool ({toolName}) is not configured; run {installCommand} to install it, then run orca setup and refresh the quota view.",
});
