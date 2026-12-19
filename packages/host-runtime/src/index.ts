export {
  DEFAULTS_TOML_PATH,
  DEFAULTS_TOML_REPO_PATH,
} from "./config/defaults-path.ts";
export {
  isValidPortNumber,
  parsePortValue,
  resolveRuntimePort,
  type InvalidPortSource,
  type PortPurpose,
  type PortSource,
  type ResolveRuntimePortOptions,
  type ResolveRuntimePortResult,
} from "./config/port.ts";
export { findTomlPathLine, mergeConfigRecords } from "./config/toml-merge.ts";
export {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  ORCHESTRATION_OVERRIDE_FILE_NAME,
  OrchestrationConfigError,
  loadOrchestrationConfig,
  resolveEffectiveOrchestrationRoleIds,
  type LoadOrchestrationConfigOptions,
  type LoadedOrchestrationConfig,
  type OrchestrationConfigIssue,
} from "./config/orchestration-config.ts";
export {
  extractAgyOwnerMessageFromStep,
  extractClaudeConversationOwnerFromContent,
  extractClaudeOwnerMessageFromRecord,
  extractClaudeOwnerTextFromContent,
  extractClaudeQueuedHumanText,
  extractClaudeSkillLoadNameFromContent,
  getClaudeRecordContent,
  isAgyOwnerStep,
  isClaudeIgnoredMetaOrSidechain,
  isClaudeOwnerRecord,
  stripAgyUserWrappers,
  type ClaudeConversationOwnerText,
} from "./conversation/owner-message-rules.ts";
export { parseLaunchdPlistEnvironment } from "./env/launchd-env.ts";
export {
  BASE_SUBPROCESS_ENV_KEYS,
  buildScrubbedSubprocessEnv,
  filterAllowedEnv,
} from "./env/subprocess-env.ts";
export {
  HC_SESSION_ENV,
  HC_SOCKET_ENV,
  HC_TERMINAL_SOCKET_ENV,
  MAX_HERDR_SOCKET_PATH_BYTES,
  ORCA_BOARD_DIST_DIR_ENV,
  ORCA_HC_BIN_ENV,
  ORCA_NO_BROWSER_ENV,
  ORCA_TAILSCALE_BIN_ENV,
  REAL_VERIFY_BOARD_DIST_SUBDIR,
  REAL_VERIFY_HC_STATE_SUBDIR,
  REAL_VERIFY_RUNTIME_DIR_PREFIX,
  REAL_VERIFY_RUNTIME_DIR_ROOT,
  buildRealVerifyEnv,
  deriveRealVerifyRuntimeDir,
  resolveRealVerifyRuntimeDir,
  type ResolvedRealVerifyRuntimeDir,
} from "./env/real-verify-env.ts";
export {
  DBUS_SESSION_BUS_ADDRESS_ENV,
  DEFAULT_ISOLATED_RUN_MARKER,
  HOME_ENV,
  TEST_ISOLATION_SCRUBBED_ENV_KEYS,
  XDG_RUNTIME_DIR_ENV,
  applyIsolatedTestEnvToProcess,
  buildIsolatedTestEnv,
  patchSubprocessIsolationEnv,
  type AppliedIsolatedTestEnv,
  type BuildIsolatedTestEnvOptions,
  type BuiltIsolatedTestEnv,
  type IsolatedTestEnvDirs,
  type PatchSubprocessIsolationEnvOptions,
} from "./env/test-isolation-env.ts";
export {
  BACKUPS_DIR_NAME,
  CONFIG_FILE_NAME,
  DB_FILE_NAME,
  DEFAULT_SERVER_PORT,
  GH_SHIM_BIN_NAME,
  GIT_SHIM_BIN_NAME,
  LAUNCHER_BIN_NAME,
  LOCK_FILE_NAME,
  LOOPBACK_HOST,
  ORCA_DATA_DIR_ENV,
  ORCA_DEFAULT_LOCALE_ENV,
  ORCA_HOME_ENV,
  ORCA_INSTALL_ROOT_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_PORT_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_URL_ENV,
  OWNER_CREDENTIAL_FILE_NAME,
  OWNER_QUOTE_EXCLUDE_FILE_NAME,
  PRIVATE_GITLEAKS_CONFIG_FILE_NAME,
  SHIMS_APP_DIR_NAME,
  XDG_CACHE_HOME_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_DATA_HOME_ENV,
  XDG_STATE_HOME_ENV,
  deriveIsolatedPort,
  formatRemoteDefaultPath,
  getDefaultAppDirSegments,
  normalizeOrcaHome,
  readAbsoluteEnvPath,
  readNonEmptyEnv,
  resolveAccountConfigDir,
  resolveDefaultAppDirs,
  resolveEffectiveHomeDir,
  resolveInstallPaths,
  resolveLegacyShimsInstallDir,
  resolvePrivateGitleaksConfigFile,
  resolveRuntimePaths,
  resolveShimsInstallDir,
  resolveSystemHomeDir,
  resolveXdgCacheHome,
  resolveXdgConfigHome,
  resolveXdgDataHome,
  resolveXdgStateHome,
  type DefaultAppDirs,
  type FormatRemoteDefaultPathOptions,
  type ResolveAccountConfigDirOptions,
  type ResolveInstallPathsOptions,
  type ResolveRuntimePathsOptions,
  type ResolvedInstallPaths,
  type ResolvedRuntimePaths,
  type RuntimeDirKind,
} from "./paths/data-locations.ts";
export {
  DEFAULT_DARWIN_LABEL,
  DEFAULT_SERVICE_NAME,
  ORCA_ISOLATED_RUN_ENV,
  OwnerCopyCollisionError,
  assertNotOwnerCopyInIsolatedRun,
  canonicalizePath,
  extractPortFromUrl,
  findOwnerCopyCollisions,
  formatOwnerCopyCollisionMessage,
  isIsolatedRun,
  type OwnerCopyCheckInput,
  type OwnerCopyCollision,
  type OwnerCopyCollisionCode,
} from "./paths/owner-copy.ts";
export {
  REAL_VERIFY_HC_SESSION_PREFIX,
  deriveIsolatedServiceIdentity,
  deriveRealVerifyHcSession,
  type IsolatedServiceIdentity,
} from "./paths/service-identity.ts";
export {
  DEFAULT_TAILSCALE_BIN,
  MACOS_TAILSCALE_APP_BIN,
  ORCA_TAILSCALE_APP_BIN_ENV,
  TAILSCALE_BE_CLI_ENV,
  resolveTailscaleCommand,
  type ResolveTailscaleCommandOptions,
  type ResolvedTailscaleCommand,
  type TailscaleCommandSource,
} from "./paths/tailscale-bin.ts";
export { computeFileSha256AndSize, type FileSha256AndSize } from "./files/file-hash.ts";
export {
  findExecutableOnPath,
  findMissingManagedEntriesInVersionDir,
  fsyncFileOrDir,
  isExecutableRegularFile,
  restoreFileBytesRemovingSqliteSidecars,
  safeRealpath,
  writeLauncherWrapperAtomic,
  writeSudoHelperScript,
} from "./files/atomic-fs.ts";
export {
  executeUpgradeResumeCoordinator,
  type ResumeCoordinatorOutcome,
  type SharedUpgradeRuntimeHooks,
} from "./files/upgrade-resume-coordinator.ts";
export {
  executeStagedUpgradeCoordinator,
  type StagedCandidateDescriptor,
  type StagedUpgradeCoordinatorOutcome,
  type StagedUpgradeCoordinatorParams,
} from "./files/upgrade-coordinators.ts";
export {
  applyRollbackSwitchWithCallbacks, evaluateUpgradePreconditions,
  readConfirmedResumeState, resolveInstalledUpgradeBaseline,
  runAllUpgradePreflights, switchAndVerifyResumeTarget,
  type CombinedPreflightOutcome, type UpgradePreconditionCheckOutcome,
} from "./files/upgrade-flow.ts";
export {
  createInitialPostStopProgress, runLockedManualRollbackSequence,
  runPostStopUpgradeSequence, runPreviousReleaseRecoverySequence,
  validatePreLockManualRollback,
  type LockedRollbackSequenceOutcome, type PostStopUpgradeProgress,
  type PreLockRollbackCheckOutcome, type PreviousReleaseRecoveryOutcome,
  type PreviousReleaseRecoveryParams,
} from "./files/upgrade-state-machine.ts";
export {
  parseUninstallCliFlags, parseUpgradeCliFlags, resolveUpgradeInvocation, validateUpgradeModeSelection,
  type ParseUninstallFlagsOutcome, type ParseUpgradeFlagsOutcome,
  type ParsedUninstallCliFlags, type ParsedUpgradeCliFlags, type ResolvedUpgradeInvocation,
} from "./paths/release-cli-flags.ts";
export {
  createTarEntryInspector, createTarStreamParser, inspectTarBuffer,
  type InspectedTarEntry, type TarEntryInspector, type TarInspectErrorCode,
  type TarInspectFailure, type TarInspectResult, type TarParseEvent,
  type TarParseStepResult, type TarStreamParser,
} from "./tar/tar-inspect.ts";
export {
  encodeTarArchiveBuffer, encodeTarEndOfArchive, encodeTarEntryHeader, encodeTarPadding,
  type TarWriteBufferEntry, type TarWriteEntryHeader,
} from "./tar/tar-write.ts";
export {
  TarGzExtractError, cleanupExtractedDestination, extractTarGzToEmptyDir,
  inspectTarGzFile, replaceSymlinkAtomic,
  type ExtractTarGzResult, type TarGzExtractErrorCode, type TarGzExtractFailure,
} from "./tar/tar-gz-fs.ts";
export { snapshotTarGzFile, type SnapshotTarGzResult, type TarSnapshotEntry } from "./tar/tar-gz-snapshot.ts";
export {
  detectExternalPackageManager, readInstallReceipt, resolveInstallReceiptPath,
  writeInstallReceiptAtomic, type ReadInstallReceiptResult,
} from "./release/install-receipt.ts";
export {
  MIN_HC_VERSION, MIN_HC_VERSION_TEXT, PINNED_GITLEAKS_VERSION, SHIM_BINS,
  SHIM_DIGEST_PATTERN, SUPPORTED_SQLITE_SCHEMA_VERSION,
  checkGitleaksVersionOutput, evaluateHcVersionOutput, extractShimExecLine,
  extractShimSnapshotDir, isAtLeastMinHcVersion, matchSingleQuotedVar,
  normalizeToolVersion, parseSemverTuple, pathReferencesVersionsDir,
  validateShimLauncherContent, verifyShimManifestJson,
  type HcVersionEvaluation, type ParsedShimLauncherInfo,
} from "./release/dependency-checks.ts";
export {
  REQUIRED_SNAPSHOT_FILES, computeSnapshotDigest, lockSnapshotReadonly,
  unlockTreeWritable, verifySnapshotReadonlyPermissions,
  type SnapshotDigestResult, type SnapshotIntegrityMessages,
} from "./release/shim-snapshot-integrity.ts";
export {
  assertSafePathValue, assertValidShebangBinary, renderGhLauncherScript,
  renderGitLauncherScript, shellSingleQuote,
  type GhLauncherMessages, type GitLauncherFastPathPolicy, type GitLauncherMessages,
  type LauncherRenderParams, type PathValidationMessages, type ShebangValidationMessages,
} from "./release/shim-launcher-render.ts";
export {
  installShimsFromSnapshot,
  type InstallShimsFromSnapshotOptions, type InstallShimsFromSnapshotResult,
} from "./release/shim-snapshot-install.ts";
export {
  applyMissingConfigTomlEntries, patchConfigTomlPaths, type ConfigPathEntry,
} from "./release/config-toml-patch.ts";
export {
  collectProtectedLeakGuardPaths, collectUninstallTargetPreviewPaths, isExactProtectedPath,
  isManagedOrcaLauncherFile, isSameOrParentOfProtectedPath, purgeNonProtectedDataHoldingLock,
  removeManagedInstallEntries, removeTreePreservingProtectedPaths,
} from "./leak-guard/protected-paths.ts";
export {
  UPGRADE_LOCK_FILE_NAME, UPGRADE_STATE_FILE_NAME, acquireUpgradeLock, clearUpgradeState,
  hasUpgradeStateFile, readUpgradeState, resolveUpgradeLockPath, resolveUpgradeStatePath,
  writeUpgradeStateAtomic, type AcquireUpgradeLockResult, type ReadUpgradeStateResult,
  type UpgradeLockRecord, type UpgradeStateRecord,
} from "./release/upgrade-lock-state.ts";
export {
  UPGRADE_BACKUP_KEEP_COUNT, compareStampedBackupsNewestFirst, formatSqliteBackupTimestamp,
  moveStagedVersionIntoVersionsAtomic, pickPreRollbackBackupName, pickUpgradeBeforeBackupName,
  rotateUpgradeBeforeBackups, writeAtomicSqliteBackupFile, type StampedBackupSortEntry,
} from "./release/upgrade-backup-rotation.ts";
export {
  commitVerifiedUpgradeDiskState, diffOrchestrationTableModels, extractOrchestrationRoleModels,
  formatOrchestrationModelDiffDetail, planOldVersionCleanup, preparePostStopBackupAndVersionMove,
  pruneOldVersionDirectories, scanShimReferencedVersionIds, type OldVersionCleanupPlan,
  type OrchestrationModelRoleChange, type OrchestrationTableModelDiff,
} from "./release/upgrade-table-diff.ts";
export {
  buildTailscaleServeOffArgs, parseTailscaleServeTargetsForPort, teardownMatchingTailscaleServeTargets,
  type ParseTailscaleServeTargetsResult, type TailscaleServeMountTarget,
} from "./release/uninstall-tailscale-serve.ts";
export {
  runBundledConfigAndOrchPrecheck, runBundledNodeSmokePrecheck,
  runBundledSqliteMigrationPrecheck, validateLocalOrchestrationOverrideInProcess,
  type ConfigPrecheckDelegationResult, type MigrationPrecheckResult,
  type NodeSmokePrecheckResult, type PrecheckCommandRunner, type PrecheckExecResult,
} from "./release/upgrade-precheck.ts";
export {
  STATE_LOCK_BASENAME_SET, buildAdoptRollbackReceipt, buildVerifiedUpgradeReceipt,
  buildVersionRollbackReceipt, computeHighestOfficialReleaseSeq, readCurrentLinkVersionId,
  resolvePrevalidatedRollbackPlan, type ManualRollbackPlan, type RollbackPlanErrorReason,
} from "./release/upgrade-runtime.ts";
