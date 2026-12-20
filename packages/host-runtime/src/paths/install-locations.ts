import { join } from "node:path";
import {
  APP_DIR_NAME,
  normalizeOrcaHome,
  readAbsoluteEnvPath,
  resolveEffectiveHomeDir,
  resolveShimsInstallDir,
  resolveXdgDataHome,
  type ResolveAccountConfigDirOptions,
} from "./xdg-paths.ts";

export const ORCA_INSTALL_ROOT_ENV = "ORCA_INSTALL_ROOT";
export const LAUNCHER_BIN_NAME = "orca";
export const GIT_SHIM_BIN_NAME = "git";
export const GH_SHIM_BIN_NAME = "gh";
export const CLAUDE_STATUSLINE_WRAPPER_BIN_NAME = "orca-claude-statusline";

export interface ResolveInstallPathsOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly orcaHomeOverride?: string;
}

export interface ResolvedInstallPaths {
  readonly isolated: boolean;
  readonly orcaHomeRoot: string | null;
  readonly installRoot: string;
  readonly binDir: string;
  readonly launcherFile: string;
  readonly shimsDir: string;
  readonly gitShimFile: string;
  readonly ghShimFile: string;
  readonly claudeStatuslineWrapperFile: string;
}

/**
 * Resolves managed program install, launcher, and outbound leak-guard shim paths.
 * Normal mode defaults to `<XDG_DATA_HOME>/orca-board` (or `ORCA_INSTALL_ROOT`),
 * `<HOME>/.local/bin/{orca,git,gh,orca-claude-statusline}`, and
 * `<XDG_DATA_HOME>/orca-board-shims`.
 * Isolated mode (`ORCA_HOME` or `orcaHomeOverride`) anchors all paths under
 * `<ORCA_HOME>/{install,bin,shims}` so they never fall back to owner defaults.
 */
export function resolveInstallPaths(
  options?: ResolveInstallPathsOptions,
): ResolvedInstallPaths {
  const env = options?.env ?? process.env;
  const accountOpts: ResolveAccountConfigDirOptions = {
    env,
    ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  };
  const effectiveHome = resolveEffectiveHomeDir(env, options?.homeDir);
  const orcaHomeRoot = normalizeOrcaHome(options?.orcaHomeOverride, env) ?? null;
  const isolated = orcaHomeRoot !== null;

  const defaultInstallRoot =
    orcaHomeRoot !== null
      ? join(orcaHomeRoot, "install")
      : join(resolveXdgDataHome(accountOpts), APP_DIR_NAME);
  const installRoot = readAbsoluteEnvPath(env, ORCA_INSTALL_ROOT_ENV) ?? defaultInstallRoot;
  const binDir =
    orcaHomeRoot !== null
      ? join(orcaHomeRoot, "bin")
      : join(effectiveHome, ".local", "bin");
  const shimsDir =
    orcaHomeRoot !== null
      ? join(orcaHomeRoot, "shims")
      : resolveShimsInstallDir(accountOpts);

  return {
    isolated,
    orcaHomeRoot,
    installRoot,
    binDir,
    launcherFile: join(binDir, LAUNCHER_BIN_NAME),
    shimsDir,
    gitShimFile: join(binDir, GIT_SHIM_BIN_NAME),
    ghShimFile: join(binDir, GH_SHIM_BIN_NAME),
    claudeStatuslineWrapperFile: join(binDir, CLAUDE_STATUSLINE_WRAPPER_BIN_NAME),
  };
}
