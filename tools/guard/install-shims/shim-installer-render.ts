import {
  assertSafePathValue as assertSharedSafePathValue,
  assertValidShebangBinary as assertSharedValidShebangBinary,
  renderGhLauncherScript as renderSharedGhLauncherScript,
  renderGitLauncherScript as renderSharedGitLauncherScript,
  shellSingleQuote as sharedShellSingleQuote,
  type GhLauncherMessages,
  type GitLauncherFastPathPolicy,
  type GitLauncherMessages,
  type LauncherRenderParams,
  type PathValidationMessages,
  type ShebangValidationMessages,
} from "@orca-board/host-runtime";
import {
  GIT_AI_ENV_WHITELIST,
  GIT_FAST_PATH_REV_PARSE_FLAGS,
  GIT_GLOBAL_BOOLEAN_FLAGS,
  GIT_GLOBAL_EQUALS_FLAGS,
  GIT_GLOBAL_EXIT_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
  GIT_GUARD_DENIED_ENV_KEYS,
} from "@orca-board/outbound-args";

export type { LauncherRenderParams };

const ZH_PATH_MESSAGES: PathValidationMessages = {
  mustBeAbsolute: (label, value) => `${label} 必须是绝对路径：${value}`,
  noControlChars: (label) => `${label} 不能包含空字节或换行符`,
};

const ZH_SHEBANG_MESSAGES: ShebangValidationMessages = {
  ...ZH_PATH_MESSAGES,
  bashLabel: "bash 路径",
  noWhitespace: (bashBin) => `bash 路径不能包含空白字符（shebang 不支持含空格的路径）：${bashBin}`,
};

const ZH_SINGLE_QUOTE_ERROR = "启动脚本字段不能包含空字节或换行符";

const ZH_GIT_LAUNCHER_MESSAGES: GitLauncherMessages = {
  headerGeneratedBy: (version) => `# 由 orca-board tools/install-shims.ts 生成（version: ${version}）`,
  headerDescription: "# 内联纯 bash 快速分流，路径与快照 SHA-256 全部写死，不依赖 HOME 或 PATH。",
  reinstallHint: "请运行 node tools/install-shims.ts 重新安装防泄露替身（见 docs/push-guard.md）。",
  invalidDepth: "git 防泄露替身检测到非法的递归深度（ORCA_BOARD_GIT_DEPTH），已中止。",
  recursiveCall: "git 防泄露替身检测到递归调用，已中止。",
  invalidRealGit: "git 防泄露替身配置的 ORCA_BOARD_REAL_GIT 无效或指向替身自身（${real_git}）。",
  shebang: ZH_SHEBANG_MESSAGES,
  singleQuoteError: ZH_SINGLE_QUOTE_ERROR,
};

const ZH_GH_LAUNCHER_MESSAGES: GhLauncherMessages = {
  headerGeneratedBy: (version) => `# 由 orca-board tools/install-shims.ts 生成（version: ${version}）`,
  headerDescription: "# 路径与快照 SHA-256 全部写死，不依赖 HOME 或 PATH；升级或改动路径后请重新运行安装脚本。",
  shebang: ZH_SHEBANG_MESSAGES,
  singleQuoteError: ZH_SINGLE_QUOTE_ERROR,
};

const GIT_FAST_PATH_POLICY: GitLauncherFastPathPolicy = {
  deniedEnvKeys: GIT_GUARD_DENIED_ENV_KEYS,
  envWhitelist: GIT_AI_ENV_WHITELIST,
  globalValueFlags: GIT_GLOBAL_VALUE_FLAGS,
  globalExitFlags: GIT_GLOBAL_EXIT_FLAGS,
  globalBooleanFlags: GIT_GLOBAL_BOOLEAN_FLAGS,
  globalEqualsFlags: GIT_GLOBAL_EQUALS_FLAGS,
  revParseFlags: GIT_FAST_PATH_REV_PARSE_FLAGS,
};

export function assertSafePathValue(value: string, label: string): void {
  assertSharedSafePathValue(value, label, ZH_PATH_MESSAGES);
}

export function assertValidShebangBinary(bashBin: string): void {
  assertSharedValidShebangBinary(bashBin, ZH_SHEBANG_MESSAGES);
}

export function shellSingleQuote(value: string): string {
  return sharedShellSingleQuote(value, ZH_SINGLE_QUOTE_ERROR);
}

export function renderGitLauncherScript(params: LauncherRenderParams): string {
  return renderSharedGitLauncherScript(params, GIT_FAST_PATH_POLICY, ZH_GIT_LAUNCHER_MESSAGES);
}

export function renderGhLauncherScript(params: LauncherRenderParams): string {
  return renderSharedGhLauncherScript(params, ZH_GH_LAUNCHER_MESSAGES);
}

export interface InstallShimsCliOptions {
  readonly showHelp: boolean;
  readonly sourceRoot?: string;
  readonly binDir?: string;
  readonly installDir?: string;
  readonly realGit?: string;
  readonly realGh?: string;
  readonly nodeBin?: string;
  readonly gitleaksBin?: string;
  readonly privateConfig?: string;
  readonly bashBin?: string;
}

const VALUE_FLAG_KEYS: Readonly<Record<string, keyof Omit<InstallShimsCliOptions, "showHelp">>> = {
  "--source-root": "sourceRoot",
  "--bin-dir": "binDir",
  "--install-dir": "installDir",
  "--real-git": "realGit",
  "--real-gh": "realGh",
  "--node-bin": "nodeBin",
  "--gitleaks-bin": "gitleaksBin",
  "--private-config": "privateConfig",
  "--bash-bin": "bashBin",
};

export const INSTALL_SHIMS_USAGE = [
  "用法：node tools/install-shims.ts [选项]",
  "",
  "把防泄露替身（git、gh）及其检查代码和依赖打包安装到带版本的只读独立快照目录，",
  "并生成路径与快照摘要全部写死、不依赖 HOME 或 PATH 的两个启动文件。",
  "",
  "选项：",
  "  --bin-dir <dir>         启动文件目录（默认 $HOME/.local/bin）",
  "  --install-dir <dir>     版本快照根目录（默认 ${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims；不能装进 orca-board 默认配置/数据/状态目录）",
  "  --source-root <dir>     orca-board 仓库根目录（默认当前脚本所在仓库）",
  "  --real-git <path>       真 git 绝对路径（默认从系统可信路径跳过替身发现）",
  "  --real-gh <path>        真 gh 绝对路径（默认从系统可信路径跳过替身发现）",
  "  --node-bin <path>       node 绝对路径（默认当前运行的 node）",
  "  --gitleaks-bin <path>   gitleaks 绝对路径（默认从可信路径发现）",
  "  --private-config <path> 本机私人词配置绝对路径（默认 ORCA_BOARD_PRIVATE_GITLEAKS，否则账号配置目录下的 gitleaks-private.toml：绝对路径的 XDG_CONFIG_HOME 或 ~/.config 下的 orca-board/）",
  "  --bash-bin <path>       bash 绝对路径（默认从系统可信路径发现）",
  "  -h, --help              显示此帮助",
  "",
].join("\n");

export function rewriteScriptShebang(scriptContent: string, bashBin: string): string {
  assertValidShebangBinary(bashBin);
  const normalized = scriptContent.replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("#!")) {
    return `#!${bashBin}\n${normalized}`;
  }
  const firstNewline = normalized.indexOf("\n");
  return firstNewline === -1
    ? `#!${bashBin}\n`
    : `#!${bashBin}${normalized.slice(firstNewline)}`;
}

function buildCliOptions(parsed: Readonly<Record<string, string>>): InstallShimsCliOptions {
  return {
    showHelp: false,
    ...(parsed["sourceRoot"] !== undefined ? { sourceRoot: parsed["sourceRoot"] } : {}),
    ...(parsed["binDir"] !== undefined ? { binDir: parsed["binDir"] } : {}),
    ...(parsed["installDir"] !== undefined ? { installDir: parsed["installDir"] } : {}),
    ...(parsed["realGit"] !== undefined ? { realGit: parsed["realGit"] } : {}),
    ...(parsed["realGh"] !== undefined ? { realGh: parsed["realGh"] } : {}),
    ...(parsed["nodeBin"] !== undefined ? { nodeBin: parsed["nodeBin"] } : {}),
    ...(parsed["gitleaksBin"] !== undefined ? { gitleaksBin: parsed["gitleaksBin"] } : {}),
    ...(parsed["privateConfig"] !== undefined ? { privateConfig: parsed["privateConfig"] } : {}),
    ...(parsed["bashBin"] !== undefined ? { bashBin: parsed["bashBin"] } : {}),
  };
}

export function parseInstallShimsArgs(
  argv: readonly string[],
): { readonly ok: true; readonly options: InstallShimsCliOptions } | { readonly ok: false; readonly error: string } {
  const parsed: Record<string, string> = {};
  for (let i = 0; i < argv.length; ) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      return { ok: true, options: { showHelp: true } };
    }
    const field = VALUE_FLAG_KEYS[arg];
    if (field === undefined) {
      return { ok: false, error: `未知参数：${arg}\n\n${INSTALL_SHIMS_USAGE}` };
    }
    const nextValue = argv[i + 1];
    if (nextValue === undefined || nextValue.trim().length === 0) {
      return { ok: false, error: `参数 ${arg} 缺少路径值\n\n${INSTALL_SHIMS_USAGE}` };
    }
    parsed[field] = nextValue;
    i += 2;
  }
  return { ok: true, options: buildCliOptions(parsed) };
}
