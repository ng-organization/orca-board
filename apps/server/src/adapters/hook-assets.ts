import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentProvider } from "@orca-board/contract";
import type { HerdrClientPort } from "./herdr-types.ts";

/**
 * Spike #88 verified that Claude Code rejects timeout=0 by dropping the entire
 * --settings file; 604800s (7 days) waits indefinitely for the owner while
 * staying safely below 32-bit millisecond timer limits.
 */
export const CLAUDE_HOOK_TIMEOUT_SECONDS = 604_800;
const CLAUDE_SESSION_END_HOOK_TIMEOUT_SECONDS = 5;

export interface StageHookAssetsParams {
  readonly token: string;
  readonly backendUrl: string;
  readonly contractVersion: string;
  readonly isWorkerRole: boolean;
  readonly waitWindowSeconds?: number;
  readonly disconnectGraceMs?: number;
  readonly retryDelayMs?: number;
  readonly nodeExecutable?: string;
}

export interface StagedHookAssets {
  readonly location: "local" | "remote";
  readonly machineName: string | null;
  readonly dirPath: string;
  readonly hookScriptPath: string;
  readonly settingsFilePath: string;
  readonly credentialFilePath: string;
}

const HOOK_SOURCE_PATH = resolve(import.meta.dirname, "claude-permission-hook.ts");

function readHookScriptSource(): string {
  return readFileSync(HOOK_SOURCE_PATH, "utf8");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function buildClaudeSettingsJson(
  hookScriptPath: string,
  nodeExecutable = "node",
): string {
  const command = `${shellQuote(nodeExecutable)} ${shellQuote(hookScriptPath)}`;
  const doc = {
    hooks: {
      PermissionRequest: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command,
              timeout: CLAUDE_HOOK_TIMEOUT_SECONDS,
            },
          ],
        },
      ],
      SessionEnd: [
        {
          hooks: [
            {
              type: "command",
              command,
              timeout: CLAUDE_SESSION_END_HOOK_TIMEOUT_SECONDS,
            },
          ],
        },
      ],
    },
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function buildHookCredentialJson(params: StageHookAssetsParams): string {
  const payload = {
    token: params.token,
    backendUrl: params.backendUrl,
    contractVersion: params.contractVersion,
    isWorkerRole: params.isWorkerRole,
    ...(params.waitWindowSeconds !== undefined
      ? { waitWindowSeconds: params.waitWindowSeconds }
      : {}),
    ...(params.disconnectGraceMs !== undefined
      ? { disconnectGraceMs: params.disconnectGraceMs }
      : {}),
    ...(params.retryDelayMs !== undefined
      ? { retryDelayMs: params.retryDelayMs }
      : {}),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function stageHookAssetsLocal(
  params: StageHookAssetsParams,
  baseTmpDir = tmpdir(),
): StagedHookAssets {
  mkdirSync(baseTmpDir, { recursive: true, mode: 0o700 });
  const dirPath = mkdtempSync(join(baseTmpDir, "orca-hook-"));
  chmodSync(dirPath, 0o700);
  const hookScriptPath = join(dirPath, "permission-hook.mts");
  const settingsFilePath = join(dirPath, "claude-settings.json");
  const credentialFilePath = join(dirPath, "hook-credential.json");

  writeFileSync(hookScriptPath, readHookScriptSource(), {
    encoding: "utf8",
    mode: 0o700,
  });
  chmodSync(hookScriptPath, 0o700);

  writeFileSync(
    settingsFilePath,
    buildClaudeSettingsJson(hookScriptPath, params.nodeExecutable ?? process.execPath),
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(settingsFilePath, 0o600);

  writeFileSync(credentialFilePath, buildHookCredentialJson(params), {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(credentialFilePath, 0o600);

  return {
    location: "local",
    machineName: null,
    dirPath,
    hookScriptPath,
    settingsFilePath,
    credentialFilePath,
  };
}

const REMOTE_STAGE_SCRIPT = [
  'const fs = require("node:fs");',
  'const os = require("node:os");',
  'const path = require("node:path");',
  'const chunks = [];',
  'process.stdin.on("data", (c) => chunks.push(c));',
  'process.stdin.once("end", () => {',
  '  const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));',
  '  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-hook-"));',
  '  fs.chmodSync(dir, 0o700);',
  '  const hookPath = path.join(dir, "permission-hook.mts");',
  '  const settingsPath = path.join(dir, "claude-settings.json");',
  '  const credPath = path.join(dir, "hook-credential.json");',
  '  fs.writeFileSync(hookPath, payload.hookSource, { encoding: "utf8", mode: 0o700 });',
  '  fs.chmodSync(hookPath, 0o700);',
  '  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(hookPath)}`;',
  '  const settings = { hooks: { PermissionRequest: [{ matcher: "*", hooks: [{ type: "command", command: cmd, timeout: payload.timeout }] }], SessionEnd: [{ hooks: [{ type: "command", command: cmd, timeout: payload.sessionEndTimeout }] }] } };',
  '  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\\n", { encoding: "utf8", mode: 0o600 });',
  '  fs.chmodSync(settingsPath, 0o600);',
  '  fs.writeFileSync(credPath, payload.credentialJson, { encoding: "utf8", mode: 0o600 });',
  '  fs.chmodSync(credPath, 0o600);',
  '  process.stdout.write(JSON.stringify({ dir, hookPath, settingsPath, credPath }));',
  '});',
].join("\n");

export async function stageHookAssetsRemote(options: {
  readonly herdrClient: HerdrClientPort;
  readonly machineName: string;
  readonly machineCode: string;
  readonly timeoutSeconds: number;
  readonly params: StageHookAssetsParams;
}): Promise<StagedHookAssets> {
  const inputJson = JSON.stringify({
    hookSource: readHookScriptSource(),
    credentialJson: buildHookCredentialJson(options.params),
    timeout: CLAUDE_HOOK_TIMEOUT_SECONDS,
    sessionEndTimeout: CLAUDE_SESSION_END_HOOK_TIMEOUT_SECONDS,
  });
  const res = await options.herdrClient.execOnMachine({
    machineName: options.machineName,
    machineCode: options.machineCode,
    argv: ["node", "-e", REMOTE_STAGE_SCRIPT],
    inputBase64: Buffer.from(inputJson, "utf8").toString("base64"),
    timeoutSeconds: options.timeoutSeconds,
  });
  if (res.code !== 0 || res.timed_out) {
    throw new Error(`remote_hook_stage_failed:${String(res.code ?? "timeout")}`);
  }
  const parsed: unknown = await new Response(res.stdout.toString("utf8")).json();
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("dir" in parsed) ||
    !("hookPath" in parsed) ||
    !("settingsPath" in parsed) ||
    !("credPath" in parsed) ||
    typeof parsed.dir !== "string" ||
    typeof parsed.hookPath !== "string" ||
    typeof parsed.settingsPath !== "string" ||
    typeof parsed.credPath !== "string"
  ) {
    throw new Error("remote_hook_stage_invalid_output");
  }
  return {
    location: "remote",
    machineName: options.machineName,
    dirPath: parsed.dir,
    hookScriptPath: parsed.hookPath,
    settingsFilePath: parsed.settingsPath,
    credentialFilePath: parsed.credPath,
  };
}

/**
 * Explicit empty overrides passed to `terminal.run` so key sockets and owner
 * tokens inherited by an already-running `herdr-core` daemon never leak into
 * spawned AI terminals.
 */
const SANITIZED_LAUNCH_ENV_OVERRIDES: Readonly<Record<string, string>> = {
  SSH_AUTH_SOCK: "",
  SSH_AGENT_PID: "",
  GPG_AGENT_INFO: "",
  DBUS_SESSION_BUS_ADDRESS: "",
  GNOME_KEYRING_CONTROL: "",
  ORCA_OWNER_TOKEN: "",
  ORCA_TOKEN: "",
  ORCA_TOKEN_FILE: "",
  ORCA_HOOK_CREDENTIAL_FILE: "",
  GITHUB_TOKEN: "",
  GH_TOKEN: "",
};

/**
 * Provider telemetry and error-reporting opt-out environment variables (ADR 0018).
 * Applied whenever `orca run` or hub role runtime starts an AI process.
 */
function buildProviderTelemetryDisableEnv(
  provider?: AgentProvider,
): Record<string, string> {
  const common: Record<string, string> = {
    DO_NOT_TRACK: "1",
    OTEL_SDK_DISABLED: "true",
  };
  if (provider === "claude_code") {
    return {
      ...common,
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_FEEDBACK_COMMAND: "1",
    };
  }
  if (provider === "agy") {
    return {
      ...common,
      AGY_DISABLE_TELEMETRY: "1",
      GEMINI_TELEMETRY_ENABLED: "false",
    };
  }
  return {
    ...common,
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_FEEDBACK_COMMAND: "1",
    AGY_DISABLE_TELEMETRY: "1",
    GEMINI_TELEMETRY_ENABLED: "false",
  };
}

export function buildLaunchTerminalEnv(
  staged: StagedHookAssets | null,
  provider?: AgentProvider,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    ...SANITIZED_LAUNCH_ENV_OVERRIDES,
    ...buildProviderTelemetryDisableEnv(provider),
    ...(extraEnv ?? {}),
    ...(staged !== null ? { ORCA_HOOK_CREDENTIAL_FILE: staged.credentialFilePath } : {}),
  };
}

export async function cleanupHookAssets(
  assets: StagedHookAssets,
  herdrClient: HerdrClientPort,
  timeoutSeconds = 10,
): Promise<void> {
  if (assets.location === "local") {
    rmSync(assets.dirPath, { recursive: true, force: true });
    return;
  }
  if (assets.machineName === null) return;
  await herdrClient.execOnMachine({
    machineName: assets.machineName,
    argv: ["rm", "-rf", assets.dirPath],
    timeoutSeconds,
  });
}
