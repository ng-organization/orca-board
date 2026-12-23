export {
  parseGeneratedCommandArgs,
  type ParseProcedureInputResult,
} from "./api-definition/arg-input.ts";
export {
  routeCliArgv,
  type GlobalCliFlags,
  type MatchedCommand,
  type RouteArgvResult,
} from "./api-definition/arg-router.ts";
export {
  callContractProcedure,
  createOrcaOpenApiLink,
  normalizeTransportError,
  type CliFetchFn,
  type OrcaClientOptions,
  type RpcCallResult,
} from "./shared/client.ts";
export {
  CONFIG_FILE_NAME,
  DEFAULT_API_PREFIX,
  DEFAULT_PORT,
  LOOPBACK_HOST,
  OWNER_CREDENTIAL_FILE_NAME,
  deriveIsolatedPort,
  resolveCliConfig,
  resolveCliPaths,
  type CliPaths,
  type ResolveCliConfigOptions,
  type ResolveCliConfigResult,
  type ResolvedCliConfig,
} from "./config/config.ts";
export {
  OwnerCredentialFileSchema,
  RestrictedCredentialFileSchema,
  resolveCliCredential,
  type CredentialResolutionResult,
  type CredentialSource,
  type ResolveCredentialOptions,
} from "./config/credentials.ts";
export {
  executeDeviceListCommand,
  executeDeviceRevokeCommand,
  formatDeviceHelp,
  formatDeviceLsHelp,
  formatDeviceRevokeHelp,
  parseDeviceCommandArgs,
  type DeviceCommandArgsResult,
  type ExecuteDeviceRpcOptions,
} from "./pairing/device-command.ts";
export {
  CLI_EXIT_CODES,
  mapErrorCodeToExitCode,
  type CliExitCode,
} from "./shared/exit-codes.ts";
export {
  defaultFileExists,
  defaultReadFileOutcome,
  defaultRealPathOutcome,
  defaultStatFileOutcome,
  type FileIdentity,
  type ReadFileOutcome,
  type RealPathOutcome,
  type StatFileOutcome,
} from "./shared/fs-defaults.ts";
export {
  DEFAULT_CLI_ALIASES,
  camelToKebab,
  extractOptionsFromInputSchema,
  formatCommandHelp,
  formatRootHelp,
  generateCliCommands,
  type CliOptionKind,
  type CliOptionSpec,
  type GenerateCliOptions,
  type GeneratedCommandSpec,
} from "./api-definition/generator.ts";
export {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  createI18nCliTranslator,
  defaultCliTranslator,
  resolveCliLocale,
  type BuildCliFailureOptions,
  type CliDetailKey,
  type CliErrorEnvelope,
  type CliFailure,
  type CliMessageKey,
  type CliTranslator,
} from "./shared/messages.ts";
export {
  buildBoardOpenUrl,
  createDefaultBrowserOpener,
  executeOpenCommand,
  formatOpenHelp,
  parseOpenCommandArgs,
  resolveBrowserCommand,
  type BrowserOpenOutcome,
  type BrowserOpener,
  type ExecuteOpenCommandOptions,
  type OpenCommandArgsResult,
  type OpenCommandOutput,
} from "./pairing/open-command.ts";
export {
  checkPairTtyGuard,
  executePairCommand,
  formatPairHelp,
  formatPairingScreenContent,
  parsePairCommandArgs,
  type ExecutePairCommandOptions,
  type PairCommandArgsResult,
  type PairCommandOutcome,
} from "./pairing/pair-command.ts";
export {
  ALT_SCREEN_ENTER,
  ALT_SCREEN_EXIT,
  CURSOR_HIDE,
  CURSOR_SHOW,
  SCREEN_CLEAR_HOME,
  createDefaultPairingScreenSession,
  renderTerminalQrCode,
  type PairingScreenExitReason,
  type PairingScreenInputStream,
  type PairingScreenIo,
  type PairingScreenOutputStream,
  type PairingScreenSession,
  type PairingScreenShowOptions,
  type PairingScreenSignalTarget,
} from "./pairing/qr.ts";
export {
  createDefaultCliDeps,
  runOrcaCli,
  type CliRuntimeDeps,
} from "./runner.ts";
export {
  executeRunCommand,
  formatRunHelp,
  parseRunCommandArgs,
  type ExecuteRunCommandOptions,
  type RunCommandArgsResult,
} from "./agents/run-command.ts";
export { executeAskpassCommand, formatAskpassHelp } from "./questions/askpass-command.ts";
export { executeAskpassHelper } from "./questions/askpass-helper.ts";
export { executeSudoCommand, formatSudoHelp } from "./questions/sudo-command.ts";
export {
  createDefaultServerLauncher,
  executeServeCommand,
  formatServeHelp,
  parseServeCommandArgs,
  resolveServerEntryPath,
  type ExecuteServeCommandOptions,
  type ServeCommandArgsResult,
  type ServerLaunchSpec,
  type ServerLauncher,
} from "./system-service/serve-command.ts";
export {
  DEFAULT_SERVICE_READY_TIMEOUT_MS,
  executeServiceCommand,
  formatServiceHelp,
  parseServiceCommandArgs,
  stopInstalledService,
  type ExecuteServiceCommandOptions,
  type ServiceCommandArgsResult,
} from "./system-service/service-command.ts";
export { stopDarwinService } from "./system-service/service-ops-darwin.ts";
export { stopLinuxService } from "./system-service/service-ops-linux.ts";
export {
  inspectInstalledServiceRuntime,
  parseLaunchdPlistEnvironment,
  parseSystemdEnvFile,
  parseSystemdInlineEnvironment,
  parseSystemdUnitEnvironmentFile,
  type InstalledServiceRuntime,
} from "./system-service/service-installed.ts";
export {
  parseLaunchctlPrintOutput,
  parseLingerOutput,
  parseSystemctlShowOutput,
  type ParsedLaunchctlPrint,
  type ParsedSystemdShow,
} from "./system-service/service-parsers.ts";
export {
  createDefaultServicePlatformAdapter,
  probeServerHealth,
  waitForServiceReady,
  type CommandExecResult,
  type HealthProbeResult,
  type ManagerRuntimeSnapshot,
  type ServicePlatformAdapter,
  type ServiceReadyOutcome,
} from "./system-service/service-platform.ts";
export {
  DEFAULT_DARWIN_LABEL,
  DEFAULT_SERVICE_NAME,
  ORCA_INSTALL_ROOT_ENV,
  buildServiceEnvironment,
  buildServicePath,
  normalizeOptionalValue,
  normalizeServicePlatform,
  renderLaunchdPlist,
  renderSystemdEnvFile,
  renderSystemdUnit,
  resolveManagedInstallPaths,
  resolveManagedInstallRoot,
  resolveServiceFiles,
  resolveServiceIdentity,
  validateServiceName,
  type ServiceDefinitionSpec,
  type ServiceIdentity,
  type ServicePaths,
  type ServicePlatform,
} from "./system-service/service-spec.ts";
export {
  SERVICE_STOP_SETTLE_MS,
  waitUntilProcessExited,
  type ServiceAction,
  type ServiceManagerKind,
  type ServiceMutationOutput,
  type ServiceOpContext,
  type ServiceOpError,
  type ServiceOpErrorKind,
  type ServiceOpResult,
  type ServiceStatusOutput,
} from "./system-service/service-types.ts";
export {
  TAILSCALE_ADMIN_DNS_URL,
  checkTailscaleSetup,
  createDefaultTailscaleRunner,
  toPublicTailscaleReport,
  type CheckTailscaleOptions,
  type PublicTailscaleCheckReport,
  type TailscaleCheckIssue,
  type TailscaleCheckMatrix,
  type TailscaleCheckReport,
  type TailscaleCommandOutcome,
  type TailscaleCommandRunner,
  type TailscaleIssueCode,
  type TailscaleReadOnlyArgs,
} from "./pairing/tailscale.ts";
export {
  buildTailscaleNotReadyFailure,
  formatTailscaleCheckHelp,
  formatTailscaleHelp,
  parseTailscaleCommandArgs,
  type TailscaleCommandArgsResult,
} from "./pairing/tailscale-command.ts";
export {
  CliMergedTomlSchema,
  CliOverrideTomlSchema,
  findTomlFieldLine,
  type CliMergedTomlConfig,
} from "./config/toml-config.ts";
export {
  PINNED_RELEASE_PUBLIC_KEY_FILENAME,
  PINNED_RELEASE_PUBLIC_KEY_PATH,
  computePublicKeyFingerprintHex,
  loadPinnedReleasePublicKey,
  parseEd25519PublicKeyPem,
  type LoadPinnedPublicKeyOptions,
  type LoadPinnedPublicKeyResult,
  type LoadedReleasePublicKey,
  type ParsePublicKeyResult,
} from "./release/public-key.ts";
export {
  verifySignedReleaseManifest,
  type ReleaseVerificationErrorCode,
  type ReleaseVerificationFailure,
  type VerifiedReleaseManifestResult,
  type VerifyReleaseManifestResult,
  type VerifySignedReleaseManifestOptions,
} from "./release/verify.ts";
export { computeFileSha256AndSize } from "@orca-board/host-runtime";
export {
  readInstalledReleaseMetadata,
  verifySignedReleaseArtifact,
  type ReadInstalledMetadataResult,
  type VerifiedReleaseArtifactResult,
  type VerifyReleaseArtifactResult,
  type VerifySignedReleaseArtifactOptions,
} from "./release/artifact-verify.ts";
export {
  extractVerifiedReleaseArchive,
  inspectReleaseArchiveTarGz,
  type ExtractArchiveErrorCode,
  type ExtractVerifiedReleaseArchiveOptions,
  type ExtractVerifiedReleaseArchiveResult,
} from "./release/extract.ts";
