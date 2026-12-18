import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASE_SUBPROCESS_ENV_KEYS,
  ORCA_BOARD_DIST_DIR_ENV,
  ORCA_DATA_DIR_ENV,
  ORCA_HC_BIN_ENV,
  ORCA_HOME_ENV,
  ORCA_ISOLATED_RUN_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_PORT_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_TAILSCALE_APP_BIN_ENV,
  ORCA_TAILSCALE_BIN_ENV,
  filterAllowedEnv,
  isIsolatedRun,
  resolveRuntimePaths,
} from "@orca-board/host-runtime";
import {
  formatBuiltinCommandHelp,
  parseStrictStringFlags,
} from "../api-definition/arg-router.ts";
import {
  DEFAULT_PORT,
  LOOPBACK_HOST,
  type ResolvedCliConfig,
} from "../config/config.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import { defaultFileExists } from "../shared/fs-defaults.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  defaultCliTranslator,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";
import {
  OwnerCopyCollisionError,
  assertOwnerCopyAllowed,
  buildOwnerCopyGuardFailure,
} from "../shared/owner-copy-guard.ts";

export interface ServerLaunchSpec {
  readonly entryPath: string;
  readonly host: typeof LOOPBACK_HOST;
  readonly port: number;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export type ServerLauncher = (spec: ServerLaunchSpec) => Promise<number>;

export type ServeCommandArgsResult =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly portOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

export function parseServeCommandArgs(
  args: readonly string[],
  translator?: CliTranslator,
): ServeCommandArgsResult {
  const parsed = parseStrictStringFlags(args, ["port", "orca-home"], translator);
  if (!parsed.ok || parsed.help) {
    return parsed;
  }
  const portOverride = parsed.values["port"];
  const orcaHomeOverride = parsed.values["orca-home"];
  return {
    ok: true,
    help: false,
    ...(portOverride !== undefined ? { portOverride } : {}),
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  };
}

export function formatServeHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return formatBuiltinCommandHelp(
    "serve",
    CLI_DETAIL_I18N_KEYS.COMMAND_SERVE_SUMMARY,
    [
      `  --port <port>      ${translator(CLI_DETAIL_I18N_KEYS.OPTION_PORT, { port: DEFAULT_PORT })}`,
      `  --orca-home <dir>  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    ],
    contractVersion,
    translator,
  );
}

export async function resolveServerEntryPath(
  env: Readonly<Record<string, string | undefined>>,
  fileExists: (filePath: string) => Promise<boolean> = defaultFileExists,
): Promise<string | null> {
  const explicit = env["ORCA_SERVER_ENTRY"]?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    const resolved = resolve(explicit);
    return (await fileExists(resolved)) ? resolved : null;
  }
  const cliDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(cliDir, "../../../server/dist/index.js"),
    resolve(cliDir, "../../../server/src/index.ts"),
  ];
  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function createDefaultServerLauncher(): ServerLauncher {
  return (spec: ServerLaunchSpec) => {
    const launchPaths = resolveRuntimePaths({ env: spec.env });
    assertOwnerCopyAllowed({
      dirs: [
        launchPaths.configDir,
        launchPaths.dataDir,
        launchPaths.stateDir,
        launchPaths.logDir,
      ],
      files: [
        launchPaths.configFile,
        launchPaths.credentialsFile,
        launchPaths.dbFile,
        launchPaths.lockFile,
      ],
      ports: [spec.port],
    });
    const childEnv: Record<string, string | undefined> = { ...spec.env };
    if (isIsolatedRun() && (childEnv[ORCA_ISOLATED_RUN_ENV]?.trim().length ?? 0) === 0) {
      childEnv[ORCA_ISOLATED_RUN_ENV] = process.env[ORCA_ISOLATED_RUN_ENV];
    }
    return new Promise<number>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [spec.entryPath], {
        stdio: "inherit",
        env: childEnv,
      });
      const forwardSigint = (): void => {
        child.kill("SIGINT");
      };
      const forwardSigterm = (): void => {
        child.kill("SIGTERM");
      };
      process.on("SIGINT", forwardSigint);
      process.on("SIGTERM", forwardSigterm);
      const cleanup = (): void => {
        process.off("SIGINT", forwardSigint);
        process.off("SIGTERM", forwardSigterm);
      };
      child.once("error", (err: Error) => {
        cleanup();
        rejectPromise(err);
      });
      child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        resolvePromise(signal !== null ? 128 : (code ?? 0));
      });
    });
  };
}

function normalizeServerExitCode(code: number): CliExitCode {
  if (code === 0) return CLI_EXIT_CODES.OK;
  if (code === 2) return CLI_EXIT_CODES.USAGE;
  if (code === 3) return CLI_EXIT_CODES.AUTH;
  if (code === 4) return CLI_EXIT_CODES.VERSION_MISMATCH;
  if (code === 5) return CLI_EXIT_CODES.BACKEND_UNAVAILABLE;
  if (code === 6) return CLI_EXIT_CODES.BACKEND_ERROR;
  return CLI_EXIT_CODES.ERROR;
}

export interface ExecuteServeCommandOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly config: ResolvedCliConfig;
  readonly orcaHomeOverride?: string;
  readonly fileExists?: (filePath: string) => Promise<boolean>;
  readonly launchServer: ServerLauncher;
  readonly translator?: CliTranslator;
}

const SERVE_ALLOWED_ENV_KEYS: ReadonlySet<string> = new Set([
  ...BASE_SUBPROCESS_ENV_KEYS,
  ORCA_DATA_DIR_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_HC_BIN_ENV,
  ORCA_TAILSCALE_BIN_ENV,
  ORCA_TAILSCALE_APP_BIN_ENV,
  ORCA_BOARD_DIST_DIR_ENV,
  "ORCA_OWNER_TOKEN",
  "ORCA_SERVICE_MODE",
  "ORCA_LANG",
]);

function buildServeLaunchEnv(
  options: ExecuteServeCommandOptions,
): Readonly<Record<string, string | undefined>> {
  const filtered = filterAllowedEnv(options.env, SERVE_ALLOWED_ENV_KEYS);
  return {
    ...filtered,
    [ORCA_PORT_ENV]: String(options.config.port),
    ...(options.config.paths.orcaHomeRoot !== null
      ? { [ORCA_HOME_ENV]: options.config.paths.orcaHomeRoot }
      : {}),
  };
}

export async function executeServeCommand(
  options: ExecuteServeCommandOptions,
): Promise<
  | { readonly ok: true; readonly exitCode: CliExitCode }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const translatorOpt =
    options.translator !== undefined ? { translator: options.translator } : {};

  const entryPath = await resolveServerEntryPath(
    options.env,
    options.fileExists ?? defaultFileExists,
  );
  if (entryPath === null) {
    return {
      ok: false,
      failure: buildCliFailure({
        code: "BACKEND_UNAVAILABLE",
        params: { startCommand: "orca serve" },
        retryable: false,
        aiHint: "report_internal_error",
        detailKey: CLI_DETAIL_I18N_KEYS.SERVER_ENTRY_NOT_FOUND,
        ...translatorOpt,
      }),
    };
  }

  try {
    const rawCode = await options.launchServer({
      entryPath,
      host: LOOPBACK_HOST,
      port: options.config.port,
      env: buildServeLaunchEnv(options),
    });
    return { ok: true, exitCode: normalizeServerExitCode(rawCode) };
  } catch (err: unknown) {
    if (err instanceof OwnerCopyCollisionError) {
      return {
        ok: false,
        failure: buildOwnerCopyGuardFailure(err.collisions, options.translator),
      };
    }
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      failure: buildCliFailure({
        code: "BACKEND_UNAVAILABLE",
        params: { startCommand: "orca serve", reason },
        retryable: false,
        aiHint: "report_internal_error",
        ...translatorOpt,
      }),
    };
  }
}
