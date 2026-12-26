import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveExecutablePath } from "../paths/executable-paths.ts";
import {
  CLAUDE_STATUSLINE_STATE_FILE_NAME,
  resolveClaudeConfigDir,
  type ResolvedInstallPaths,
  type ResolvedRuntimePaths,
} from "../paths/data-locations.ts";
import { assertNotOwnerCopyInIsolatedRun, canonicalizePath } from "../paths/owner-copy.ts";
import {
  isInvalidJsonError,
  isManagedStatuslineCommand,
  readExistingCommandStatusLine,
  readSettingsSnapshot,
  updateSettingsJsonWithHashRetry,
  writeFileAtomicChecked,
  type SettingsJsonObject,
} from "./settings-file.ts";
import {
  formatManagedStatuslineCommand,
  renderClaudeStatuslineWrapper,
  resolveEffectiveStatuslineStateDir,
} from "./wrapper-script.ts";

export const CLAUDE_STATUSLINE_STATE_SCHEMA_VERSION = 1;

export interface ClaudeStatuslineState {
  readonly schemaVersion: typeof CLAUDE_STATUSLINE_STATE_SCHEMA_VERSION;
  readonly wrapperPath: string;
  readonly managedCommand: string;
  readonly settingsPath: string;
  readonly resolvedSettingsPath: string;
  readonly stateDir: string;
  readonly previousStatusLine: SettingsJsonObject | null;
}

// Keep @orca-board/contract and zod dynamically imported so host-runtime stays
// free of eager contract/zod loads during test-runner isolation setup (#257).
export async function readClaudeStatuslineState(stateFile: string): Promise<ClaudeStatuslineState | null> {
  if (!existsSync(stateFile)) return null;
  try {
    const raw = readFileSync(stateFile, "utf8");
    const [{ parseJson }, { z }] = await Promise.all([
      import("@orca-board/contract"),
      import("zod"),
    ]);
    const stateSchema = z.object({
      schemaVersion: z.literal(CLAUDE_STATUSLINE_STATE_SCHEMA_VERSION),
      wrapperPath: z.string().min(1),
      managedCommand: z.string().min(1),
      settingsPath: z.string().min(1),
      resolvedSettingsPath: z.string().min(1),
      stateDir: z.string().min(1),
      previousStatusLine: z.record(z.string(), z.unknown()).nullable(),
    });
    return parseJson(raw, stateSchema);
  } catch (err: unknown) {
    if (isInvalidJsonError(err)) return null;
    if (err instanceof Error && "code" in err) {
      const code = err.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return null;
    }
    throw err;
  }
}

function writeClaudeStatuslineState(stateFile: string, state: ClaudeStatuslineState): void {
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  writeFileAtomicChecked(stateFile, `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

function writeWrapperScript(wrapperFile: string, content: string): void {
  mkdirSync(dirname(wrapperFile), { recursive: true, mode: 0o755 });
  writeFileAtomicChecked(wrapperFile, content, 0o700);
}

export type InstallStatuslineOutcome =
  | { readonly status: "not_applicable"; readonly code: "skipped" | "no_current" | "no_claude" }
  | { readonly status: "pass"; readonly code: "installed" | "refreshed"; readonly changed: boolean }
  | {
      readonly status: "warn";
      readonly code: "state_missing" | "invalid_json" | "read_only" | "unreadable" | "conflict" | "unsupported_statusline";
      readonly detail?: string;
    };

export interface InstallClaudeStatuslineOptions {
  readonly installPaths: ResolvedInstallPaths;
  readonly runtimePaths: ResolvedRuntimePaths;
  readonly serviceStateDir?: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly orcaHomeOverride?: string;
  readonly claudeConfigDirOverride?: string;
  readonly configuredClaudePath?: string | undefined;
  readonly skip?: boolean;
  readonly confirmInstall?: () => Promise<boolean>;
}

interface InstallContext {
  readonly claudeConfigDir: string;
  readonly settingsPath: string;
  readonly wrapperFile: string;
  readonly managedCommand: string;
  readonly effectiveStateDir: string;
  readonly stateFile: string;
}

function resolveInstallContext(options: InstallClaudeStatuslineOptions): InstallContext {
  const claudeConfigDir = resolveClaudeConfigDir({
    env: options.env,
    homeDir: options.homeDir,
    ...(options.orcaHomeOverride !== undefined ? { orcaHomeOverride: options.orcaHomeOverride } : {}),
    ...(options.claudeConfigDirOverride !== undefined
      ? { claudeConfigDirOverride: options.claudeConfigDirOverride }
      : {}),
  });
  const wrapperFile = options.installPaths.claudeStatuslineWrapperFile;
  const serviceDir = options.serviceStateDir?.trim();
  const effectiveStateDir =
    serviceDir !== undefined && serviceDir.length > 0 ? serviceDir : options.runtimePaths.stateDir;
  return {
    claudeConfigDir,
    settingsPath: join(claudeConfigDir, "settings.json"),
    wrapperFile,
    managedCommand: formatManagedStatuslineCommand(wrapperFile),
    effectiveStateDir,
    stateFile: join(effectiveStateDir, CLAUDE_STATUSLINE_STATE_FILE_NAME),
  };
}

function prevCmdOf(state: ClaudeStatuslineState): string {
  const raw = state.previousStatusLine?.["command"];
  return typeof raw === "string" ? raw : "";
}

async function refreshExistingManagedInstall(
  options: InstallClaudeStatuslineOptions,
  ctx: InstallContext,
  resolvedSettingsPath: string,
): Promise<InstallStatuslineOutcome> {
  const existingStateFile = join(
    resolveEffectiveStatuslineStateDir({
      wrapperFile: ctx.wrapperFile,
      serviceStateDir: options.serviceStateDir ?? null,
      runtimeStateDir: options.runtimePaths.stateDir,
    }),
    CLAUDE_STATUSLINE_STATE_FILE_NAME,
  );
  const prevState = await readClaudeStatuslineState(existingStateFile);
  if (prevState === null) return { status: "warn", code: "state_missing" };
  const wrapperContent = renderClaudeStatuslineWrapper({
    installRoot: options.installPaths.installRoot,
    stateDir: ctx.effectiveStateDir,
    wrapperPath: ctx.wrapperFile,
    prevCmd: prevCmdOf(prevState),
  });
  writeWrapperScript(ctx.wrapperFile, wrapperContent);
  writeClaudeStatuslineState(ctx.stateFile, {
    ...prevState,
    stateDir: ctx.effectiveStateDir,
    resolvedSettingsPath,
  });
  return { status: "pass", code: "refreshed", changed: true };
}

async function applyFreshInstall(
  options: InstallClaudeStatuslineOptions,
  ctx: InstallContext,
  resolvedSettingsPath: string,
  previousStatusLine: SettingsJsonObject | null,
  prevCmd: string,
): Promise<InstallStatuslineOutcome> {
  const wrapperHadFile = existsSync(ctx.wrapperFile);
  const stateHadFile = existsSync(ctx.stateFile);
  writeWrapperScript(
    ctx.wrapperFile,
    renderClaudeStatuslineWrapper({
      installRoot: options.installPaths.installRoot,
      stateDir: ctx.effectiveStateDir,
      wrapperPath: ctx.wrapperFile,
      prevCmd,
    }),
  );
  writeClaudeStatuslineState(ctx.stateFile, {
    schemaVersion: CLAUDE_STATUSLINE_STATE_SCHEMA_VERSION,
    wrapperPath: ctx.wrapperFile,
    managedCommand: ctx.managedCommand,
    settingsPath: ctx.settingsPath,
    resolvedSettingsPath,
    stateDir: ctx.effectiveStateDir,
    previousStatusLine,
  });
  const updateRes = await updateSettingsJsonWithHashRetry(ctx.settingsPath, (current) => {
    const info = readExistingCommandStatusLine(current);
    if (info.kind === "unsupported") return { kind: "unsupported", detail: info.detail };
    const baseStatus = info.kind === "command" ? info.object : {};
    return {
      kind: "write",
      nextValue: { ...current, statusLine: { ...baseStatus, type: "command", command: ctx.managedCommand } },
    };
  });
  if (!updateRes.ok) {
    if (!wrapperHadFile) rmSync(ctx.wrapperFile, { force: true });
    if (!stateHadFile) rmSync(ctx.stateFile, { force: true });
    return { status: "warn", code: updateRes.reason, detail: updateRes.detail };
  }
  return { status: "pass", code: "installed", changed: updateRes.changed };
}

export async function installClaudeStatusline(options: InstallClaudeStatuslineOptions): Promise<InstallStatuslineOutcome> {
  if (options.skip === true) return { status: "not_applicable", code: "skipped" };
  const ctx = resolveInstallContext(options);
  if (!existsSync(join(options.installPaths.installRoot, "current"))) {
    return { status: "not_applicable", code: "no_current" };
  }
  const claudeBin = resolveExecutablePath("claude", {
    configuredPath: options.configuredClaudePath,
    pathText: options.env["PATH"],
    env: options.env,
    homeDir: options.homeDir,
    includeWellKnownDirs: true,
  });
  if (claudeBin === null && !existsSync(ctx.claudeConfigDir)) {
    return { status: "not_applicable", code: "no_claude" };
  }
  assertNotOwnerCopyInIsolatedRun({
    files: [canonicalizePath(ctx.settingsPath), canonicalizePath(ctx.wrapperFile)],
  });
  const existingRead = await readSettingsSnapshot(ctx.settingsPath);
  if (!existingRead.ok) return { status: "warn", code: existingRead.reason, detail: existingRead.detail };
  const statusInfo = readExistingCommandStatusLine(existingRead.snapshot.value);
  if (statusInfo.kind === "unsupported") {
    return { status: "warn", code: "unsupported_statusline", detail: statusInfo.detail };
  }
  const alreadyManaged =
    statusInfo.kind === "command" &&
    isManagedStatuslineCommand(statusInfo.command, ctx.managedCommand, ctx.wrapperFile);
  if (alreadyManaged) {
    return refreshExistingManagedInstall(options, ctx, existingRead.snapshot.targetPath);
  }
  if (options.confirmInstall !== undefined && !(await options.confirmInstall())) {
    return { status: "not_applicable", code: "skipped" };
  }
  const previousStatusLine = statusInfo.kind === "command" ? statusInfo.object : null;
  const prevCmd = statusInfo.kind === "command" ? statusInfo.command : "";
  return applyFreshInstall(options, ctx, existingRead.snapshot.targetPath, previousStatusLine, prevCmd);
}

export async function refreshClaudeStatuslineIfManaged(
  options: Omit<InstallClaudeStatuslineOptions, "skip">,
): Promise<boolean> {
  const wrapperFile = options.installPaths.claudeStatuslineWrapperFile;
  const effectiveStateDir = resolveEffectiveStatuslineStateDir({
    wrapperFile,
    serviceStateDir: options.serviceStateDir ?? null,
    runtimeStateDir: options.runtimePaths.stateDir,
  });
  const state = await readClaudeStatuslineState(join(effectiveStateDir, CLAUDE_STATUSLINE_STATE_FILE_NAME));
  if (state === null) return false;
  const targetSettings = existsSync(state.resolvedSettingsPath) ? state.resolvedSettingsPath : state.settingsPath;
  const readRes = await readSettingsSnapshot(targetSettings);
  if (!readRes.ok) return false;
  const statusInfo = readExistingCommandStatusLine(readRes.snapshot.value);
  if (
    statusInfo.kind !== "command" ||
    !isManagedStatuslineCommand(statusInfo.command, state.managedCommand, state.wrapperPath)
  ) {
    return false;
  }
  writeWrapperScript(
    state.wrapperPath,
    renderClaudeStatuslineWrapper({
      installRoot: options.installPaths.installRoot,
      stateDir: effectiveStateDir,
      wrapperPath: state.wrapperPath,
      prevCmd: prevCmdOf(state),
    }),
  );
  return true;
}
