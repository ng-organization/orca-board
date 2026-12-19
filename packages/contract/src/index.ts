export type { AnyContractRouter } from "@orpc/contract";
export {
  RestrictedCredentialFileSchema,
  StagedCredentialFileSchema,
  type RestrictedCredentialFile,
  type StagedCredentialFile,
} from "./agents/credentials.ts";
export * from "./agents/owner-credential.ts";
export * from "./agents/shared-config-schema.ts";
export * from "./agents/board-ordering.ts";
export {
  BoardSettingsOutputSchema,
  CONTRACT_COMMON_SCHEMAS,
  CONTRACT_VERSION,
  boardSettingsContract,
  contract,
  createPairingProcedure,
  exchangePairingProcedure,
  getBoardSettingsProcedure,
  listAgentsProcedure,
  listDevicesProcedure,
  markAgentReadProcedure,
  revokeDeviceProcedure,
  subscribeEventsProcedure,
  type BoardSettingsContract,
  type BoardSettingsOutput,
  type Contract,
  type ContractInputs,
  type ContractOutputs,
} from "./agents/contract.ts";
export {
  CreatePairingInputSchema,
  CreatePairingOutputSchema,
  DeviceSummarySchema,
  ExchangePairingByCodeInputSchema,
  ExchangePairingByShortCodeInputSchema,
  ExchangePairingInputSchema,
  ExchangePairingOutputSchema,
  ListDevicesOutputSchema,
  PAIRING_EXCHANGE_RATE_LIMIT,
  PAIRING_TTL_SECONDS,
  PUBLIC_BOARD_SHELL_ASSETS,
  PairingBoardUrlSchema,
  PublicBoardShellAssetSchema,
  RevokeDeviceInputSchema,
  RevokeDeviceOutputSchema,
  UNAUTHENTICATED_API_PROCEDURES,
  UNAUTHENTICATED_SURFACE_POLICY,
  type CreatePairingInput,
  type CreatePairingOutput,
  type DeviceSummary,
  type ExchangePairingByCodeInput,
  type ExchangePairingByShortCodeInput,
  type ExchangePairingInput,
  type ExchangePairingOutput,
  type ListDevicesOutput,
  type PairingBoardUrl,
  type PublicBoardShellAsset,
  type RevokeDeviceInput,
  type RevokeDeviceOutput,
} from "./agents/devices.ts";
export {
  AGENT_FILES_ERROR_CODES,
  AGENT_FILES_ERROR_EXIT_CATEGORIES,
  AGENT_FILES_ERROR_MESSAGE_I18N_KEYS,
  AGENT_NOT_FOUND_ERROR,
  AI_HINT_CODES,
  AI_HINT_I18N_KEYS,
  ALL_AI_HINT_CODES,
  ALL_AI_HINT_I18N_KEYS,
  ALL_ERROR_CODES,
  ALL_ERROR_MESSAGE_I18N_KEYS,
  AgentNotFoundErrorDataSchema,
  AiHintCodeSchema,
  AllAiHintCodeSchema,
  AllApiErrorSchema,
  AllErrorCodeSchema,
  ApiErrorSchema,
  BackendUnavailableErrorDataSchema,
  COMMON_ERRORS,
  ContractVersionMismatchErrorDataSchema,
  DEVICE_NOT_FOUND_ERROR,
  DeviceNotFoundErrorDataSchema,
  ERROR_CODES,
  ERROR_EXIT_CATEGORIES,
  ERROR_EXIT_CATEGORY_VALUES,
  ERROR_MESSAGE_I18N_KEYS,
  EmptyErrorParamsSchema,
  ErrorCodeSchema,
  ErrorParamValueSchema,
  ErrorParamsSchema,
  ForbiddenErrorDataSchema,
  INVALID_ONE_TIME_CODE_ERROR,
  ISSUES_ERROR_CODES,
  ISSUES_ERROR_EXIT_CATEGORIES,
  ISSUES_ERROR_MESSAGE_I18N_KEYS,
  InternalErrorDataSchema,
  InvalidInputErrorDataSchema,
  InvalidOneTimeCodeErrorDataSchema,
  RATE_LIMITED_ERROR,
  RateLimitedErrorDataSchema,
  SEGMENT2_AI_HINT_CODES,
  SEGMENT2_AI_HINT_I18N_KEYS,
  SEGMENT2_ERROR_CODES,
  SEGMENT2_ERROR_MESSAGE_I18N_KEYS,
  SLASH_COMMANDS_ERROR_CODES,
  SLASH_COMMANDS_ERROR_EXIT_CATEGORIES,
  SLASH_COMMANDS_ERROR_MESSAGE_I18N_KEYS,
  UNAUTHORIZED_CONTRACT_POLICY,
  UnauthorizedErrorDataSchema,
  type AiHintCode,
  type AiHintI18nKey,
  type AllAiHintCode,
  type AllAiHintI18nKey,
  type AllApiError,
  type AllErrorCode,
  type AllErrorMessageI18nKey,
  type ApiError,
  type ErrorCode,
  type ErrorExitCategory,
  type ErrorMessageI18nKey,
  type ErrorParamValue,
  type ErrorParams,
} from "./api-definition/errors.ts";
export {
  AgentActivityEventSchema,
  AgentRemovedEventSchema,
  AgentUpsertedEventSchema,
  BoardEventSchema,
  SnapshotEventSchema,
  SubscribeEventsInputSchema,
  decideSseResumeAction,
  shouldApplyBoardEvent,
  type AgentActivityEvent,
  type AgentRemovedEvent,
  type AgentUpsertedEvent,
  type BoardEvent,
  type BoardEventApplyDecision,
  type SnapshotEvent,
  type SseResumeAction,
  type SseResumeCursorState,
  type SubscribeEventsInput,
} from "./agents/events.ts";
export {
  API_PREFIX,
  AUTHORIZATION_HEADER,
  AgentIdSchema,
  BearerTokenSchema,
  CONTRACT_VERSION_HEADER,
  DeviceIdSchema,
  DeviceNameSchema,
  EventSeqSchema,
  IsoTimestampSchema,
  LOCAL_MACHINE_CODE,
  LocalProjectIdSchema,
  MAX_AGENT_NAME_LENGTH,
  MachineCodeSchema,
  OTHER_PROJECT_ID,
  OneTimeCodeSchema,
  OrcaWorkGroupLabelSchema,
  OtherProjectIdSchema,
  PAIRING_SHORT_CODE_ALPHABET,
  PAIRING_SHORT_CODE_LENGTH,
  PairingShortCodeInputSchema,
  PairingShortCodeSchema,
  PositiveEventSeqSchema,
  ProjectIdSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  WorkGroupIdSchema,
  extractLocalProjectMachineCode,
  extractMachineCode,
  formatPairingShortCode,
  isOrcaWorkGroupLabel,
  isProjectCompatibleWithMachine,
  isScopedToMachine,
  normalizePairingShortCode,
  type AgentId,
  type BearerToken,
  type DeviceId,
  type DeviceName,
  type EventSeq,
  type IsoTimestamp,
  type LocalProjectId,
  type MachineCode,
  type OneTimeCode,
  type OrcaWorkGroupLabel,
  type OtherProjectId,
  type PairingShortCode,
  type PairingShortCodeInput,
  type PositiveEventSeq,
  type ProjectId,
  type RemoteRepoProjectId,
  type TerminalId,
  type WorkGroupId,
} from "./shared/identifiers.ts";
export {
  IdentitySchema,
  LiaisonRoleIdentitySchema,
  OwnerIdentitySchema,
  RoleIdentitySchema,
  StandaloneAgentIdentitySchema,
  WorkGroupRoleIdentitySchema,
  type Identity,
  type LiaisonRoleIdentity,
  type OwnerIdentity,
  type RoleIdentity,
  type StandaloneAgentIdentity,
  type WorkGroupRoleIdentity,
} from "./shared/identity.ts";
export { parseJson } from "./api-definition/parse-json.ts";
export {
  BearerAccessSchema,
  OneTimeCodeAccessSchema,
  ProcedureAccessSchema,
  ProcedureAllowedAgentStatusesSchema,
  ProcedureCliSchema,
  ProcedureRateLimitSchema,
  ProcedureScopeSchema,
  baseProcedure,
  canIdentityCallProcedureAccess,
  defineProcedure,
  listContractProcedures,
  type ContractProcedureEntry,
  type ProcedureAccess,
  type ProcedureCli,
  type ProcedureMeta,
  type ProcedureRateLimit,
  type ProcedureRouteOptions,
  type ProcedureScope,
} from "./api-definition/procedure.ts";
export {
  validateContractMetadata,
  type ContractMetadataViolation,
} from "./api-definition/procedure-validate.ts";
export {
  ORIGIN_REMOTE_NAME,
  deriveLocalProjectId,
  deriveRemoteProjectId,
  normalizeGitRemoteUrl,
} from "./agents/remote-url.ts";
export {
  AgentSummarySchema,
  ListAgentsOutputSchema,
  MarkAgentReadInputSchema,
  MarkAgentReadOutputSchema,
  OTHER_PROJECT_SUMMARY,
  ProjectGroupSchema,
  ProjectSummarySchema,
  isAgentMachineReachable,
  type AgentSummary,
  type ListAgentsOutput,
  type MarkAgentReadInput,
  type MarkAgentReadOutput,
  type ProjectGroup,
  type ProjectSummary,
} from "./agents/schemas.ts";
export {
  RenameAgentInputSchema,
  RenameAgentOutputSchema,
  renameAgentProcedure,
  type RenameAgentInput,
  type RenameAgentOutput,
} from "./agents/rename.ts";
export { sha256Hex } from "./shared/sha256.ts";
export { computeContractVersion } from "./api-definition/version.ts";
export * from "./shared/vocabulary.ts";
export * from "./shared/session-identifiers.ts";
export * from "./conversation/conversation-errors.ts";
export * from "./terminals/pin.ts";
export * from "./terminals/terminals.ts";
export * from "./terminals/terminal-events.ts";
export * from "./terminals/terminal-screen-stream.ts";
export * from "./conversation/conversation-blocks.ts";
export * from "./conversation/conversations.ts";
export * from "./conversation/conversation-events.ts";
export * from "./agents/agent-actions.ts";
export * from "./conversation/slash-commands.ts";
export * from "./conversation/agent-files.ts";
export * from "./conversation/conversation-contract.ts";
export * from "./questions/question-identifiers.ts";
export * from "./questions/question-errors.ts";
export * from "./questions/question-types.ts";
export * from "./questions/questions.ts";
export * from "./questions/question-events.ts";
export * from "./questions/questions-contract.ts";
export * from "./release/collaboration-identifiers.ts";
export * from "./release/release.ts";
export * from "./gh/ci.ts";
export * from "./gh/issues.ts";
export * from "./pairing/tailscale-status.ts";
export * from "./pairing/tailscale-serve.ts";
export * from "./quota/quota-schemas.ts";
export * from "./quota/quota-contract.ts";
export * from "./quota/quota-functions.ts";
export * from "./quota/quota-output-scrub.ts";
export * from "./config/ai-programs.ts";
export * from "./config/roles.ts";
export * from "./config/workflow.ts";
export * from "./config/project-merge.ts";

