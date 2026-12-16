import { contract, type AnyContractRouter } from "@orca-board/contract";
import {
  ORCA_TAILSCALE_BIN_ENV,
  readNonEmptyEnv,
  resolveEffectiveHomeDir,
} from "@orca-board/host-runtime";
import type { CliFetchFn } from "./shared/client.ts";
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
import { DEFAULT_CLI_ALIASES } from "./api-definition/generator.ts";
import {
  createI18nCliTranslator,
  resolveCliLocale,
  type CliTranslator,
} from "./shared/messages.ts";
import { createDefaultBrowserOpener, type BrowserOpener } from "./pairing/open-command.ts";
import { createDefaultPairingScreenSession, type PairingScreenSession } from "./pairing/qr.ts";
import { createDefaultServerLauncher, type ServerLauncher } from "./system-service/serve-command.ts";
import {
  createDefaultServicePlatformAdapter,
  type ServicePlatformAdapter,
} from "./system-service/service-platform.ts";
import { createDefaultTailscaleRunner, type TailscaleCommandRunner } from "./pairing/tailscale.ts";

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
  readonly cwd?: string;
}

export function createDefaultCliDeps(overrides?: Partial<CliRuntimeDeps>): CliRuntimeDeps {
  const env = overrides?.env ?? process.env;
  const realHome = overrides?.realHomeDir ?? overrides?.homeDir ?? resolveSystemHomeDir();
  const usesDefaultTailscaleRunner =
    overrides?.usesDefaultTailscaleRunner ??
    (overrides?.runTailscaleCommand === undefined);
  return {
    env,
    homeDir: overrides?.homeDir ?? resolveEffectiveHomeDir(env, realHome),
    realHomeDir: realHome,
    router: overrides?.router ?? contract,
    aliases: overrides?.aliases ?? DEFAULT_CLI_ALIASES,
    writeStdout: overrides?.writeStdout ?? ((t: string) => { process.stdout.write(t); }),
    writeStderr: overrides?.writeStderr ?? ((t: string) => { process.stderr.write(t); }),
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
    pairingScreen:
      overrides?.pairingScreen ?? createDefaultPairingScreenSession(),
    translator: overrides?.translator ?? createI18nCliTranslator(resolveCliLocale(env)),
    ...(overrides?.cwd !== undefined ? { cwd: overrides.cwd } : {}),
  };
}
