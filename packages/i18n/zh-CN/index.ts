import { zhCnAlerts } from "./alerts.ts";
import { zhCnBoard } from "./board.ts";
import { zhCnCli } from "./cli.ts";
import { zhCnCliQuota } from "./cli_quota.ts";
import { zhCnCliService } from "./cli_service.ts";
import { zhCnCliSide } from "./cli_side.ts";
import { zhCnCliStatusline } from "./cli_statusline.ts";
import { zhCnCommon } from "./common.ts";
import { zhCnConversation } from "./conversation.ts";
import { zhCnErrors } from "./errors.ts";
import { zhCnQuestions } from "./questions.ts";
import { zhCnQuota } from "./quota.ts";
import { zhCnShellRecovery } from "./shell_recovery.ts";

export const zhCnMessages = {
  ...zhCnAlerts,
  ...zhCnBoard,
  ...zhCnCli,
  ...zhCnCliQuota,
  ...zhCnCliService,
  ...zhCnCliSide,
  ...zhCnCliStatusline,
  ...zhCnCommon,
  ...zhCnConversation,
  ...zhCnErrors,
  ...zhCnQuestions,
  ...zhCnQuota,
  ...zhCnShellRecovery,
} as const;
