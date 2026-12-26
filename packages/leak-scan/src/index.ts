export {
  decodeBytesToScanLines,
  decodeOutboundTextCandidates,
  detectBinaryBytes,
  detectTextEncoding,
  isValidUtf8Bytes,
  type DetectedTextEncoding,
} from "./shared/binary-text.ts";
export {
  parseDiffAddedLines,
  parseDiffEntries,
  type DiffLocationFormatter,
} from "./git/diff-parser.ts";
export {
  hasExecutableCommand,
  inspectPrivateConfigReadable,
  isExecutableFile,
  resolvePrivateConfigPath,
  type PrivateConfigCheckResult,
} from "./leak-guard/private-config-probe.ts";
export {
  MAX_SHIM_SCRIPT_BYTES,
  isShimScriptFileSync,
  resolveNonShimGitBinary,
} from "./git/git-binary-resolve.ts";
export {
  assertReadOnlyGitArgs,
  captureReadOnlyGitBuffer,
  captureReadOnlyGitText,
  formatGitFailure,
  verifyGitBinary,
  type GitCommandBufferResult,
  type GitCommandTextResult,
} from "./git/git-command.ts";
export {
  isValidRemoteName,
  listGitRemotes,
  resolveRemoteMainTree,
  stripGitRepoOverrideEnv,
  type GitRemoteEntry,
  type ListGitRemotesResult,
  type ResolveRemoteMainTreeResult,
} from "./leak-guard/git-public-main.ts";
export {
  extractGitCommitFiles,
  extractGitStagedFiles,
  type ExtractFilesOutcome,
  type GitExecContext,
} from "./git/git-extract.ts";
export { extractPrePushFiles } from "./git/git-pre-push-extract.ts";
export {
  extractBinaryQuoteCandidateLines,
  type ExtractedCandidateLine,
} from "./git/binary-quote-extract.ts";
export {
  extractPrePushAddedTexts,
  type ExtractPrePushAddedOutcome,
  type PrePushAddedBlob,
  type PrePushAddedCommit,
  type PrePushAddedFile,
  type PrePushAddedLine,
  type PrePushAddedRef,
  type PrePushAddedTag,
} from "./git/git-pre-push-added.ts";
export {
  extractGitRangeContent,
  parseRawDiffTreeZ,
  type ExtractedGitChangedFile,
  type ExtractedGitCommit,
  type ExtractedGitTag,
  type GitRangeExtractOutcome,
  type GitRangeLimits,
  type GitTagInput,
} from "./git/git-range-extract.ts";
export {
  runGitleaksStdin,
  spawnGitleaksProcess,
  type GitleaksSpawnParams,
} from "./leak-guard/gitleaks-runner.ts";
export {
  BLOCK_SEPARATOR_LINES,
  buildScanPayload,
  normalizeLineForScan,
  normalizePathForScan,
  normalizeUnderscoreBoundary,
  type BuiltScanPayload,
  type ScanPayloadLocation,
} from "./leak-guard/payload.ts";
export {
  CHECK_ADJUSTMENT_LABEL,
  classifyProtectedPath,
  inspectWorkspacePackageJsonChange,
  isProtectedPath,
  type PackageJsonDiffInput,
  type ProtectedPathCategory,
  type ProtectedPathClassification,
  type WorkspacePackageJsonInspection,
} from "./leak-guard/protected-paths.ts";
export {
  DEFAULT_GIT_COMMAND_TIMEOUT_MS,
  DEFAULT_GITLEAKS_CONFIG_TOML,
  DEFAULT_GITLEAKS_TIMEOUT_MS,
  DEFAULT_GIT_GITLEAKS_TIMEOUT_MS,
  GITLEAKS_LEAK_EXIT_CODE,
  GitleaksReportSchema,
  PrePushUpdateSchema,
  compareCodeUnitOrder,
  formatPathToken,
  formatRefToken,
  formatUnknownError,
  getErrorCode,
  isIgnorableFsProbeError,
  isZeroSha,
  killChildProcessGroup,
  parsePrePushUpdates,
  shortContentHash,
  type GitleaksFinding,
  type GitleaksScanOutcome,
  type KillChildGroupDeps,
  type KillChildGroupOutcome,
  type LeakCategory,
  type LeakFinding,
  type LeakScanResult,
  type PrePushUpdate,
  type ScanSourceLine,
  type ScanVirtualFile,
} from "./shared/types.ts";
export { isGitleaksControlRelPath } from "./leak-guard/virtual-scan-batches.ts";
export {
  OWNER_QUOTE_ROLE_MARKER,
  extractConversationLineDetails,
  extractOwnerMessageFromLine,
  extractOwnerMessagesFromConversation,
  isRoleMarkerOwnerMessage,
  type ExtractedConversationLine,
  type OwnerQuoteConversationFormat,
} from "./leak-guard/owner-quote-conversation.ts";
export {
  DEFAULT_OWNER_QUOTE_MAX_GAP_TOKENS,
  DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS,
  DEFAULT_OWNER_QUOTE_SHINGLE_K,
  DEFAULT_OWNER_QUOTE_UNSTRIPPED_THRESHOLD_UNITS,
  buildShingleKey,
  createOwnerQuoteMatcher,
  inspectTextWithPostingLookup,
  stripCodeForProse,
  tokenizeMixedUnits,
  type InspectOwnerQuoteParams,
  type OwnerQuoteCheckResult,
  type OwnerQuoteMatcher,
  type OwnerQuoteMatcherOptions,
  type OwnerQuotePass,
  type OwnerQuotePostingLookup,
  type QuoteToken,
  type ShinglePosting,
} from "./leak-guard/owner-quote-matcher.ts";
export { MAX_OWNER_QUOTE_HITS, OwnerQuoteTooRepetitiveError } from "./shared/owner-quote-hits.ts";
export {
  discoverConversationFiles,
  resolveDefaultOwnerQuoteCacheDir,
  resolveDefaultOwnerQuoteExcludeFile,
  resolveDefaultOwnerQuoteRoots,
  type DiscoveredConversationFile,
} from "./conversation/conversation-discovery.ts";
export {
  emptyOwnerQuoteExcludeList,
  loadOwnerQuoteExcludeList,
  matchesExcludeList,
  parseOwnerQuoteExcludeListText,
  type ConversationExcludeSubject,
  type OwnerQuoteExcludeList,
} from "./conversation/exclude-list.ts";
export {
  DEFAULT_OWNER_QUOTE_DAYS,
  DEFAULT_SNAPSHOT_MAX_STALENESS_MS,
  checkSnapshotHeartbeatFreshness,
  checkTextAgainstOwnerQuoteCache,
  checkTextWithPublicMainCache,
  openDualOwnerQuoteSession,
  openOwnerQuoteCacheSession,
  updateOwnerQuoteCache,
  type CheckOwnerQuoteAndPublicMainOptions,
  type CheckOwnerQuoteCacheOptions,
  type DualOwnerQuoteSession,
  type OpenDualOwnerQuoteSessionOptions,
  type OpenOwnerQuoteCacheSessionOptions,
  type OwnerQuoteCacheCheckResult,
  type OwnerQuoteCacheSession,
  type OwnerQuoteCacheUpdateResult,
  type PublicMainCheckTarget,
  type SnapshotHeartbeatFreshnessInput,
  type SnapshotHeartbeatFreshnessResult,
  type UpdateOwnerQuoteCacheOptions,
} from "./conversation/owner-quote-cache.ts";
export {
  exportPureHashSnapshot,
  verifyPureHashSnapshot,
  type ExportPureHashSnapshotOptions,
  type ExportPureHashSnapshotResult,
  type VerifyPureHashSnapshotResult,
} from "./conversation/quote-snapshot.ts";
export {
  OwnerQuoteCacheError,
  type OwnerQuoteCacheErrorCode,
  type OwnerQuoteLockHolder,
  type OwnerQuoteLockOperation,
  type OwnerQuoteLockProcess,
} from "./conversation/quote-cache-store.ts";
export {
  computePublicMainMask,
  splitUnmaskedTokenRuns,
  type PublicMainPosting,
  type PublicMainPostingLookup,
} from "./leak-guard/public-main-mask.ts";
export {
  mayContainOwnerMessageLine,
} from "./conversation/transcript-scanner.ts";
export {
  openPublicMainSessionForTree,
  type OpenPublicMainSessionOptions,
  type PublicMainSession,
} from "./conversation/public-main-cache.ts";
export {
  scanContentItems,
  scanLines,
  scanVirtualFiles,
  type GitleaksRuleTiming,
  type ScanContentItem,
} from "./leak-guard/virtual-scan.ts";
