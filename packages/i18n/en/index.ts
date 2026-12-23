import { defineTranslation } from "../src/types.ts";
import type { zhCnMessages } from "../zh-CN/index.ts";
import { enAlerts } from "./alerts.ts";
import { enBoard } from "./board.ts";
import { enCli } from "./cli.ts";
import { enCliQuota } from "./cli_quota.ts";
import { enCliService } from "./cli_service.ts";
import { enCliSide } from "./cli_side.ts";
import { enCliStatusline } from "./cli_statusline.ts";
import { enCliWatchdog } from "./cli_watchdog.ts";
import { enCommon } from "./common.ts";
import { enConversation } from "./conversation.ts";
import { enErrors } from "./errors.ts";
import { enQuestions } from "./questions.ts";
import { enQuota } from "./quota.ts";
import { enShellRecovery } from "./shell_recovery.ts";

export const enMessages = defineTranslation<typeof zhCnMessages>()({
  ...enAlerts,
  ...enBoard,
  ...enCli,
  ...enCliQuota,
  ...enCliService,
  ...enCliSide,
  ...enCliStatusline,
  ...enCliWatchdog,
  ...enCommon,
  ...enConversation,
  ...enErrors,
  ...enQuestions,
  ...enQuota,
  ...enShellRecovery,
});
