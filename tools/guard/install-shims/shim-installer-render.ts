import {
  assertSafePathValue,
  assertValidShebangBinary,
  renderGhLauncherScript,
  renderGitLauncherScript as renderSharedGitLauncherScript,
  shellSingleQuote,
  type GitLauncherFastPathPolicy,
  type LauncherRenderParams,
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

export {
  assertSafePathValue,
  assertValidShebangBinary,
  renderGhLauncherScript,
  shellSingleQuote,
  type LauncherRenderParams,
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

export function renderGitLauncherScript(params: LauncherRenderParams): string {
  return renderSharedGitLauncherScript(params, GIT_FAST_PATH_POLICY);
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
