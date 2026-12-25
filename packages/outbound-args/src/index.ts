export {
  ArgvSchema,
  type EnvRecord,
} from "./git/argv.ts";
export {
  GIT_AI_ENV_WHITELIST,
  GIT_GUARD_DENIED_ENV_KEYS,
  GIT_GUARD_ENV_WHITELIST,
  findDisallowedGitEnvVars,
  isSafeEditorEnvValue,
  sanitizeGitEnv,
} from "./git/env-policy.ts";
export {
  GIT_ALLOWED_SUBCOMMANDS,
  GIT_DISALLOWED_GLOBAL_FLAGS,
  GIT_FAST_PATH_REV_PARSE_FLAGS,
  GIT_GLOBAL_BOOLEAN_FLAGS,
  GIT_GLOBAL_EQUALS_FLAGS,
  GIT_GLOBAL_EXIT_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
  GIT_PUSH_BOOLEAN_LONG_FLAGS,
  GIT_PUSH_DISALLOWED_LONG_FLAGS,
  GIT_PUSH_VALUE_FLAGS,
  GIT_REMOTE_WRITE_SUBCOMMANDS,
  GIT_SAFE_SUBMODULE_ACTIONS,
} from "./git/constants.ts";
export {
  GENERATED_GIT_SUBCOMMAND_OPTIONS,
  type CompactGitOptionTuple,
} from "./git/generated-options.ts";
export {
  getGitSubcommandOptionSpec,
  validateGitSubcommandArgs,
  type GitSubcommandOptionSpec,
  type SubcommandArgsCheckResult,
} from "./git/subcommand-args.ts";
export {
  isAllowedGitConfigOverride,
  parseGitGlobalArgs,
  stripInjectedHooksPathParam,
  type GitGlobalParseResult,
} from "./git/global.ts";
export {
  MAX_GIT_ALIAS_DEPTH,
  buildGitAliasLookupArgs,
  isShellAlias,
  parseGitAliasLookupOutput,
  splitGitAliasCommandLine,
  type GitAliasLookupFn,
  type GitAliasLookupResult,
  type SplitAliasResult,
} from "./git/alias.ts";
export {
  isGitRemoteUrlLike,
  normalizeBranchDestination,
  parseGitPushRefspec,
  type ParsedGitRefspec,
  type ParseRefspecResult,
} from "./git/refspec.ts";
export {
  parseGitPushInvocation,
  type GitCommandDecision,
  type GitDenyCode,
  type GitPushFlagsSummary,
  type ParseGitPushContext,
  type ParsedGitPushPlan,
} from "./git/push.ts";
export {
  classifyGitPush,
  judgeGitPush,
  type ClassifyGitPushOptions,
  type GitPushJudgement,
  type GitPushRefusalCode,
  type GitPushVerdict,
} from "./git/push-verdict.ts";
export {
  resolveGitCommand,
  resolveGitCommandSync,
  type ResolveGitCommandOptions,
} from "./git/command.ts";
export {
  hasNonEmptyBoundRepoAliases,
  parseBoundRepoAliases,
  resolveBoundRepoSet,
  verifyGhTargetRepo,
  type BoundRepoAliasesInput,
  type BoundRepoAliasesResult,
  type BoundRepoSet,
  type BoundRepoSetResult,
} from "./gh/repo/bound-repo.ts";
export { verifyGhApiBoundRepo } from "./gh/repo/api-bound-repo.ts";
export {
  extractGhRepoFromResourceUrl,
  isApiEndpointRepoPlaceholder,
  parseGhRepoRef,
  type GhRepoCheckResult,
  type ParsedGhRepoRef,
} from "./gh/repo/repo-ref.ts";
export {
  parseGitRemoteVerboseAndGhResolved,
  verifyCwdGitRemotesAgainstBoundRepo,
  type CwdRemoteCheckResult,
  type GitRemoteConfigEntry,
  type ParseGitRemotesResult,
} from "./gh/repo/cwd-remote.ts";
export { GENERATED_GH_NO_TEXT_WRITE_RULES } from "./gh/rules/generated-no-text-write-rules.ts";
export {
  GENERATED_GH_READ_RULES,
  type CompactGhReadRuleTuple,
} from "./gh/rules/generated-read-rules.ts";
export {
  getGhReadSubcommandRule,
  scanGhNoTextWriteSubcommandRest,
  scanGhReadSubcommandRest,
  type DecodedGhReadRule,
  type GhReadRestScanResult,
} from "./gh/rules/read-scan.ts";
export {
  GH_API_READ_METHODS,
  GH_NON_REPO_CONTEXT_GROUPS,
  GH_NON_REPO_CONTEXT_SUBCOMMANDS,
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_POSITIONAL_REPO_SLUG_SUBCOMMANDS,
  GH_SAFE_READ_SUBCOMMANDS,
  GH_SAFE_ROOT_SUBCOMMANDS,
} from "./gh/rules/flags.ts";
export type {
  GhFileRefItem,
  GhInlineTextItem,
  GhPayloadLabelKind,
} from "./gh/rules/rules.ts";
export {
  analyzeGhCommand,
  type AnalyzeGhOptions,
  type GhCommandDecision,
  type GhDenyCode,
  type GhOutboundPlan,
} from "./gh/command/command.ts";
