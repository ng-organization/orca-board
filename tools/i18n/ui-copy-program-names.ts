import type { I18nViolation, ParsedMessageEntry } from "./ast-inspect.ts";
import { PENDING_FIX_ISSUE_PATTERN, type PendingFixIssue } from "./ui-copy-slot-limits.ts";

interface PendingFixProgramException {
  readonly reasonKind: "pending_fix";
  readonly reason: string;
  readonly issue: PendingFixIssue;
  readonly allowedCommands: readonly string[];
}

interface IntentionalProgramException {
  readonly reasonKind: "intentional";
  readonly reason: string;
  readonly allowedCommands: readonly string[];
}

export type ProgramNameException = PendingFixProgramException | IntentionalProgramException;

const EXCLUDED_CLI_FILES: ReadonlySet<string> = new Set([
  "cli.ts",
  "cli_generated_option.part.ts",
  "cli_quota.ts",
  "cli_service.ts",
  "cli_side.ts",
  "cli_statusline.ts",
  "cli_watchdog.ts",
  "work_overview_cli.part.ts",
]);

const EXCLUDED_KEY_PREFIX = /^(?:cli|work_overview_cli|errors\.askpass)\./u;

const FORBIDDEN_PROGRAM_PATTERN =
  /\b(?:orca\s+(?:run|board|serve|pair|device|status|quota|side|journal|setup|uninstall|upgrade|watchdog|statusline|work|group|doctor|help)|orca-board|herdr-core|launchd|launchctl|systemd|systemctl)\b|mcp__/giu;

export const PROGRAM_NAME_EXCEPTIONS: Readonly<Record<string, ProgramNameException>> = {
  "alerts.push.brand_title": {
    reasonKind: "intentional",
    reason: "正式产品品牌名。",
    allowedCommands: ["orca-board"],
  },
  "board.brand_name": {
    reasonKind: "intentional",
    reason: "正式产品品牌名。",
    allowedCommands: ["orca-board"],
  },
  "board.page_title": {
    reasonKind: "intentional",
    reason: "正式产品品牌名。",
    allowedCommands: ["orca-board"],
  },
  "shell_recovery.forbidden_title": {
    reasonKind: "intentional",
    reason: "正式产品品牌名。",
    allowedCommands: ["orca-board"],
  },
  "shell_recovery.unavailable_title": {
    reasonKind: "intentional",
    reason: "正式产品品牌名。",
    allowedCommands: ["orca-board"],
  },
  "board.pairing_tips_body": {
    reasonKind: "intentional",
    reason: "教用户在终端执行配对命令，仅放行该命令。",
    allowedCommands: ["orca pair"],
  },
  "quota.provider_install_tool_next": {
    reasonKind: "intentional",
    reason: "教用户在终端安装完成后初始化，仅放行该命令。",
    allowedCommands: ["orca setup"],
  },
  "errors.hint.verify_device_id": {
    reasonKind: "intentional",
    reason: "教用户在终端排查设备编号，仅放行该命令。",
    allowedCommands: ["orca device"],
  },
  "errors.hint.retry_with_backoff": {
    reasonKind: "intentional",
    reason: "教用户在终端确认后台服务，仅放行该命令。",
    allowedCommands: ["orca serve"],
  },
  "board.empty_body": {
    reasonKind: "pending_fix",
    reason: "空态正文露出内部程序名 herdr-core，归 #1621 改写。",
    issue: "#1621",
    allowedCommands: ["herdr-core"],
  },
  "errors.message.launch_provider_unsupported": {
    reasonKind: "pending_fix",
    reason: "共享报错露出 orca run，归 #2079 改写。",
    issue: "#2079",
    allowedCommands: ["orca run"],
  },
  "errors.message.agent_launch_failed": {
    reasonKind: "pending_fix",
    reason: "共享报错露出 herdr-core，归 #2079 改写。",
    issue: "#2079",
    allowedCommands: ["herdr-core"],
  },
  "errors.hint.check_credentials": {
    reasonKind: "pending_fix",
    reason: "共享提示露出 herdr-core，归 #2079 改写。",
    issue: "#2079",
    allowedCommands: ["herdr-core"],
  },
  "errors.hint.verify_machine_target": {
    reasonKind: "pending_fix",
    reason: "共享提示露出 herdr-core，归 #2079 改写。",
    issue: "#2079",
    allowedCommands: ["herdr-core"],
  },
};

export interface ProgramNameCheckOptions {
  readonly exceptions?: Readonly<Record<string, ProgramNameException>>;
}

function isExcludedEntry(entry: ParsedMessageEntry): boolean {
  if (EXCLUDED_KEY_PREFIX.test(entry.key)) return true;
  const slashIdx = entry.file.lastIndexOf("/");
  const baseName = slashIdx >= 0 ? entry.file.slice(slashIdx + 1) : entry.file;
  return EXCLUDED_CLI_FILES.has(baseName);
}

function findMatchedTokens(text: string): readonly string[] {
  const seen = new Set<string>();
  const matches: string[] = [];
  for (const match of text.matchAll(FORBIDDEN_PROGRAM_PATTERN)) {
    const token = match[0].replace(/\s+/gu, " ").toLowerCase();
    if (!seen.has(token)) {
      seen.add(token);
      matches.push(match[0]);
    }
  }
  return matches;
}

function buildAllowedSet(exception: ProgramNameException | undefined): ReadonlySet<string> {
  if (exception === undefined) return new Set();
  return new Set(exception.allowedCommands.map((cmd) => cmd.replace(/\s+/gu, " ").toLowerCase()));
}

function validateProgramException(
  key: string,
  entry: ParsedMessageEntry,
  exception: ProgramNameException,
  violations: I18nViolation[],
): void {
  if (exception.reasonKind === "pending_fix" && !PENDING_FIX_ISSUE_PATTERN.test(exception.issue.trim())) {
    violations.push({
      file: entry.file,
      line: entry.line,
      message: `词条 "${key}" 的程序名待修例外（pending_fix）必须填写格式为 #数字 的真实单号。`,
    });
  }
  if (exception.allowedCommands.length === 0) {
    violations.push({
      file: entry.file,
      line: entry.line,
      message: `词条 "${key}" 的程序名例外必须声明 allowedCommands，不能整句放过。`,
    });
  }
}

function checkEntryProgramNames(
  entry: ParsedMessageEntry,
  exceptions: Readonly<Record<string, ProgramNameException>>,
  violations: I18nViolation[],
): void {
  if (isExcludedEntry(entry)) return;
  const exception = exceptions[entry.key];
  if (exception !== undefined) {
    validateProgramException(entry.key, entry, exception, violations);
  }
  const allowed = buildAllowedSet(exception);
  for (const branch of entry.branches) {
    const branchKey = entry.isPlural ? `${entry.key}.${branch.name}` : entry.key;
    for (const token of findMatchedTokens(branch.text)) {
      const normalized = token.replace(/\s+/gu, " ").toLowerCase();
      if (!allowed.has(normalized)) {
        violations.push({
          file: entry.file,
          line: entry.line,
          message: `非 CLI 词条 "${branchKey}" 露出未登记的程序名或命令 "${token}"；请移除内部程序名或按单个命令登记例外。`,
        });
      }
    }
  }
}

export function checkForbiddenProgramNames(
  zhEntries: ReadonlyMap<string, ParsedMessageEntry>,
  enEntries: ReadonlyMap<string, ParsedMessageEntry>,
  violations: I18nViolation[],
  options: ProgramNameCheckOptions = {},
): void {
  const exceptions = options.exceptions ?? PROGRAM_NAME_EXCEPTIONS;
  for (const entry of zhEntries.values()) {
    checkEntryProgramNames(entry, exceptions, violations);
  }
  for (const entry of enEntries.values()) {
    checkEntryProgramNames(entry, exceptions, violations);
  }
}
