import { createInterface } from "node:readline/promises";
import { contract, type AnyContractRouter, type BearerToken } from "@orca-board/contract";
import {
  ORCA_TAILSCALE_BIN_ENV,
  hasUpgradeStateFile,
  readNonEmptyEnv,
  resolveEffectiveHomeDir,
  resolveRuntimePaths,
} from "@orca-board/host-runtime";
import {
  invalidOptionFailure,
  type GlobalCliFlags,
  type MatchedCommand,
} from "./api-definition/arg-router.ts";
import { DEFAULT_CLI_ALIASES } from "./api-definition/generator.ts";
import type { BuiltinHandlerContext } from "./builtin-handlers.ts";
import { resolveCliConfig, type ResolvedCliConfig } from "./config/config.ts";
import { resolveCliCredential } from "./credentials/credentials.ts";
import { createDefaultBrowserOpener, type BrowserOpener } from "./pairing/open-command.ts";
import { createDefaultPairingScreenSession, type PairingScreenSession } from "./pairing/qr.ts";
import { createDefaultTailscaleRunner, type TailscaleCommandRunner } from "./pairing/tailscale.ts";
import type { CliFetchFn } from "./shared/client.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "./shared/exit-codes.ts";
import {
  defaultFileExists,
  defaultReadFileOutcome,
  defaultRealPathOutcome,
  defaultStatFileOutcome,
  resolveSystemHomeDir,
  type ReadFileOutcome,
  type RealPathOutcome,
  type StatFileOutcome,
} from "./shared/fs-defaults.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  createI18nCliTranslator,
  resolveCliLocale,
  type CliFailure,
  type CliTranslator,
} from "./shared/messages.ts";
import { createDefaultServerLauncher, type ServerLauncher } from "./system-service/serve-command.ts";
import {
  createDefaultServicePlatformAdapter,
  type ServicePlatformAdapter,
} from "./system-service/service-platform.ts";

type CliConfirmPrompt = (message: string) => Promise<boolean>;

async function defaultConfirmPrompt(message: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${message} [y/N]: `);
    return /^(?:y|yes)$/iu.test(answer.trim());
  } finally {
    rl.close();
  }
}

export interface CliRuntimeDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly realHomeDir: string;
  readonly router: AnyContractRouter;
  readonly aliases: Readonly<Record<string, readonly (readonly string[])[]>>;
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
  readonly readFileOutcome: (filePath: string) => Promise<ReadFileOutcome>;
  readonly resolveRealPathOutcome: (filePath: string) => Promise<RealPathOutcome>;
  readonly statFileOutcome: (filePath: string) => Promise<StatFileOutcome>;
  readonly fileExists: (filePath: string) => Promise<boolean>;
  readonly fetchImpl?: CliFetchFn;
  readonly openBrowser: BrowserOpener;
  readonly launchServer: ServerLauncher;
  readonly serviceAdapter: ServicePlatformAdapter;
  readonly runTailscaleCommand: TailscaleCommandRunner;
  readonly usesDefaultTailscaleRunner?: boolean;
  readonly pairingScreen: PairingScreenSession;
  readonly translator: CliTranslator;
  readonly isInteractiveTty?: boolean;
  readonly confirmPrompt?: CliConfirmPrompt;
  readonly cwd?: string;
}

export function createDefaultCliDeps(overrides?: Partial<CliRuntimeDeps>): CliRuntimeDeps {
  const env = overrides?.env ?? process.env;
  const realHome = overrides?.realHomeDir ?? overrides?.homeDir ?? resolveSystemHomeDir();
  const usesDefaultTailscaleRunner =
    overrides?.usesDefaultTailscaleRunner ?? (overrides?.runTailscaleCommand === undefined);
  return {
    env,
    homeDir: overrides?.homeDir ?? resolveEffectiveHomeDir(env, realHome),
    realHomeDir: realHome,
    router: overrides?.router ?? contract,
    aliases: overrides?.aliases ?? DEFAULT_CLI_ALIASES,
    writeStdout:
      overrides?.writeStdout ??
      ((t: string) => {
        process.stdout.write(t);
      }),
    writeStderr:
      overrides?.writeStderr ??
      ((t: string) => {
        process.stderr.write(t);
      }),
    readFileOutcome: overrides?.readFileOutcome ?? defaultReadFileOutcome,
    resolveRealPathOutcome: overrides?.resolveRealPathOutcome ?? defaultRealPathOutcome,
    statFileOutcome: overrides?.statFileOutcome ?? defaultStatFileOutcome,
    fileExists: overrides?.fileExists ?? defaultFileExists,
    ...(overrides?.fetchImpl !== undefined ? { fetchImpl: overrides.fetchImpl } : {}),
    openBrowser: overrides?.openBrowser ?? createDefaultBrowserOpener(),
    launchServer: overrides?.launchServer ?? createDefaultServerLauncher(),
    serviceAdapter:
      overrides?.serviceAdapter ??
      createDefaultServicePlatformAdapter({
        fileExists: overrides?.fileExists ?? defaultFileExists,
        ...(overrides?.fetchImpl !== undefined ? { fetchImpl: overrides.fetchImpl } : {}),
      }),
    runTailscaleCommand:
      overrides?.runTailscaleCommand ??
      createDefaultTailscaleRunner({
        bin: readNonEmptyEnv(env, ORCA_TAILSCALE_BIN_ENV),
        env,
      }),
    usesDefaultTailscaleRunner,
    pairingScreen: overrides?.pairingScreen ?? createDefaultPairingScreenSession(),
    translator: overrides?.translator ?? createI18nCliTranslator(resolveCliLocale(env)),
    isInteractiveTty:
      overrides?.isInteractiveTty ??
      ("isTTY" in process.stdin && process.stdin.isTTY && "isTTY" in process.stdout && process.stdout.isTTY),
    confirmPrompt: overrides?.confirmPrompt ?? defaultConfirmPrompt,
    ...(overrides?.cwd !== undefined ? { cwd: overrides.cwd } : {}),
  };
}

export function emitCliJson(write: (text: string) => void, value: unknown): void {
  write(`${JSON.stringify(value, null, 2)}\n`);
}

export function emitCliFailure(deps: CliRuntimeDeps, failure: CliFailure): CliExitCode {
  emitCliJson(deps.writeStderr, failure.envelope);
  return failure.exitCode;
}

async function resolveAuthenticatedContext(
  deps: CliRuntimeDeps,
  urlOverride: string | undefined,
  orcaHomeOverride: string | undefined,
): Promise<
  | { readonly ok: true; readonly config: ResolvedCliConfig; readonly token: BearerToken }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const resolved = await resolveCliConfig({
    ...deps,
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    ...(urlOverride !== undefined ? { urlOverride } : {}),
  });
  if (!resolved.ok) return resolved;
  const cred = await resolveCliCredential({
    ...deps,
    ownerTokenPath: resolved.config.paths.ownerTokenPath,
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  });
  if (!cred.ok) return cred;
  if (
    urlOverride === undefined &&
    readNonEmptyEnv(deps.env, "ORCA_URL") === undefined &&
    cred.backendUrl !== undefined
  ) {
    const withCredUrl = await resolveCliConfig({
      ...deps,
      ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
      urlOverride: cred.backendUrl,
    });
    return withCredUrl.ok ? { ok: true, config: withCredUrl.config, token: cred.token } : withCredUrl;
  }
  return { ok: true, config: resolved.config, token: cred.token };
}

function resolveConsistentFlagOverride(
  field: "url" | "orca-home",
  subcommandValue: string | undefined,
  globalValue: string | undefined,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false; readonly failure: CliFailure } {
  if (
    subcommandValue !== undefined &&
    globalValue !== undefined &&
    subcommandValue !== globalValue
  ) {
    return {
      ok: false,
      failure: invalidOptionFailure(field, `conflicting_${field}_options`, translator),
    };
  }
  return { ok: true, value: subcommandValue ?? globalValue };
}

export async function runAuthenticatedCliAction(
  deps: CliRuntimeDeps,
  globals: GlobalCliFlags,
  overrides: { readonly urlOverride?: string; readonly orcaHomeOverride?: string },
  contractVersion: string,
  action: (
    clientOptions: {
      readonly router: AnyContractRouter;
      readonly apiBaseUrl: string;
      readonly token: BearerToken;
      readonly contractVersion: string;
      readonly fetchImpl?: CliFetchFn;
      readonly translator: CliTranslator;
    },
    config: ResolvedCliConfig,
  ) => Promise<
    | { readonly ok: true; readonly data: unknown; readonly emitStdout?: boolean }
    | { readonly ok: false; readonly failure: CliFailure }
  >,
): Promise<CliExitCode> {
  const urlRes = resolveConsistentFlagOverride("url", overrides.urlOverride, globals.url, deps.translator);
  if (!urlRes.ok) return emitCliFailure(deps, urlRes.failure);
  const homeRes = resolveConsistentFlagOverride(
    "orca-home", overrides.orcaHomeOverride, globals.orcaHome, deps.translator,
  );
  if (!homeRes.ok) return emitCliFailure(deps, homeRes.failure);
  const ctx = await resolveAuthenticatedContext(deps, urlRes.value, homeRes.value);
  if (!ctx.ok) return emitCliFailure(deps, ctx.failure);
  const result = await action(
    {
      router: deps.router,
      apiBaseUrl: ctx.config.apiBaseUrl,
      token: ctx.token,
      contractVersion,
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      translator: deps.translator,
    },
    ctx.config,
  );
  if (!result.ok) return emitCliFailure(deps, result.failure);
  if (result.emitStdout !== false) emitCliJson(deps.writeStdout, result.data);
  return CLI_EXIT_CODES.OK;
}

export function buildBuiltinHandlerContext(deps: CliRuntimeDeps): BuiltinHandlerContext {
  return {
    env: deps.env,
    homeDir: deps.homeDir,
    realHomeDir: deps.realHomeDir,
    writeStdout: deps.writeStdout,
    writeStderr: deps.writeStderr,
    isInteractiveTty:
      deps.isInteractiveTty ??
      ("isTTY" in process.stdin && process.stdin.isTTY && "isTTY" in process.stdout && process.stdout.isTTY),
    confirmPrompt: deps.confirmPrompt ?? (() => Promise.resolve(false)),
    fileExists: deps.fileExists,
    openBrowser: deps.openBrowser,
    launchServer: deps.launchServer,
    serviceAdapter: deps.serviceAdapter,
    runTailscaleCommand: deps.runTailscaleCommand,
    ...(deps.usesDefaultTailscaleRunner !== undefined
      ? { usesDefaultTailscaleRunner: deps.usesDefaultTailscaleRunner }
      : {}),
    pairingScreen: deps.pairingScreen,
    translator: deps.translator,
    emitJsonStdout: (value: unknown) => {
      emitCliJson(deps.writeStdout, value);
    },
    emitFailure: (failure: CliFailure) => emitCliFailure(deps, failure),
    resolveConfig: (overrides) => resolveCliConfig({ ...deps, ...overrides }),
    runAuthenticated: (globals, overrides, contractVersion, action) =>
      runAuthenticatedCliAction(deps, globals, overrides, contractVersion, action),
  };
}

export function maybeEmitResidualUpgradeStateNotice(match: MatchedCommand, deps: CliRuntimeDeps): void {
  if (match.kind === "root_help" || match.kind === "version") return;
  if (match.globals.help || match.args.includes("-h") || match.args.includes("--help") || match.args[0] === "help") {
    return;
  }
  const isUpgradeRecovery =
    match.kind === "builtin" &&
    match.name === "upgrade" &&
    (match.args.includes("--resume") || match.args.includes("--rollback"));
  if (isUpgradeRecovery) return;
  const homeIdx = match.args.indexOf("--orca-home");
  const argHome = homeIdx >= 0 ? match.args[homeIdx + 1] : undefined;
  const validArgHome = argHome !== undefined && !argHome.startsWith("-") ? argHome : undefined;
  const orcaHome = validArgHome ?? match.globals.orcaHome;
  const rt = resolveRuntimePaths({
    env: deps.env,
    homeDir: deps.homeDir,
    ...(orcaHome !== undefined ? { orcaHomeOverride: orcaHome } : {}),
  });
  if (hasUpgradeStateFile(rt.stateDir)) {
    deps.writeStderr(`${deps.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_RESIDUAL_NOTICE)}\n`);
  }
}
