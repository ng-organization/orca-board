import { SIDE_COMMON_SCHEMAS, startSideTaskProcedure } from "../work-groups/side-contract.ts";
import type {
  InferContractRouterInputs,
  InferContractRouterOutputs,
} from "@orpc/contract";
import {
  BoardSettingsOutputSchema,
  createPairingProcedure,
  exchangePairingProcedure,
  getBoardSettingsProcedure,
  listAgentsProcedure,
  listDevicesProcedure,
  markAgentReadProcedure,
  revokeDeviceProcedure,
  subscribeEventsProcedure,
} from "../agents/contract.ts";
import {
  CreatePairingInputSchema,
  CreatePairingOutputSchema,
  DeviceSummarySchema,
  ExchangePairingInputSchema,
  ExchangePairingOutputSchema,
  ListDevicesOutputSchema,
  RevokeDeviceInputSchema,
  RevokeDeviceOutputSchema,
} from "../agents/devices.ts";
import {
  AgentActivityEventSchema,
  AgentRemovedEventSchema,
  AgentUpsertedEventSchema,
  BoardEventSchema,
  SnapshotEventSchema,
  SubscribeEventsInputSchema,
} from "../agents/events.ts";
import { renameAgentProcedure } from "../agents/rename.ts";
import {
  ALERTS_COMMON_SCHEMAS,
  getPushConfigProcedure,
  reportPresenceProcedure,
  rotateVapidProcedure,
  sendTestPushProcedure,
  subscribePushProcedure,
  unsubscribePushProcedure,
} from "../alerts/alerts-contract.ts";
import {
  AgentSummarySchema,
  ListAgentsOutputSchema,
  MarkAgentReadInputSchema,
  MarkAgentReadOutputSchema,
  ProjectGroupSchema,
  ProjectSummarySchema,
} from "../agents/schemas.ts";
import { listAgentFilesProcedure } from "../conversation/agent-files.ts";
import {
  SEGMENT3_COMMON_SCHEMAS,
  getConversationOutputProcedure,
  getConversationProcedure,
  interruptAgentProcedure,
  listConversationSessionsProcedure,
  readTerminalScreenProcedure,
  resizeTerminalScreenProcedure,
  sendAgentMessageProcedure,
  sendTerminalScreenInputProcedure,
  subscribeConversationProcedure,
  uploadAgentImageProcedure,
  watchTerminalScreenProcedure,
} from "../conversation/conversation-contract.ts";
import { listAgentSlashCommandsProcedure } from "../conversation/slash-commands.ts";
import { listCiProcedure } from "../gh/ci.ts";
import { getIssueProcedure, listIssuesProcedure } from "../gh/issues.ts";
import { Segment5BoardEventSchema } from "../questions/question-events.ts";
import {
  SEGMENT5_COMMON_SCHEMAS,
  answerQuestionProcedure,
  cancelQuestionProcedure,
  launchAgentProcedure,
  listQuestionsProcedure,
  registerQuestionProcedure,
  waitQuestionProcedure,
} from "../questions/questions-contract.ts";
import { getAgentQuotaProcedure, listQuotaProcedure } from "../quota/quota-contract.ts";
import { IdentitySchema, OwnerIdentitySchema } from "../shared/identity.ts";
import { pinTerminalProcedure } from "../terminals/pin.ts";
import {
  ConversationUpdatedEventSchema,
  TerminalRemovedEventSchema,
  TerminalUpsertedEventSchema,
} from "../terminals/terminal-events.ts";
import {
  getWatchdogStatsProcedure,
  getWatchdogStatusProcedure,
  submitWatchdogFeedbackProcedure,
} from "../work-groups/watchdog.ts";
import {
  WORK_GROUPS_COMMON_SCHEMAS,
  acquireSlotProcedure,
  checkWorkGroupDeviceProcedure,
  disbandWorkGroupProcedure,
  dispatchWorkGroupsProcedure,
  getWorkGroupProcedure,
  listSlotsProcedure,
  listWorkGroupsProcedure,
  mergeWorkGroupProcedure,
  releaseSlotProcedure,
  reportDispatchProcedure,
  reportWorkGroupProcedure,
  setWorkGroupQueueProcedure,
  spawnWorkGroupProcedure,
  startWorkGroupProcedure,
  waitAllWorkGroupsProcedure,
  waitWorkGroupProcedure,
} from "../work-groups/work-groups-contract.ts";
import { contractPartModules } from "#contract-part-modules";
import { assembleContract } from "./contract-parts.ts";
import {
  ListRecentErrorsOutputSchema,
  RecentErrorEntrySchema,
  listRecentErrorsProcedure,
} from "./recent-errors.ts";
import { computeContractVersion } from "./version.ts";

/**
 * The hand-written half of the contract; new procedures go into `<feature>/<name>.part.ts` instead.
 * `pairing.exchange` is the sole unauthenticated API procedure (ADR 0014).
 */
export const baseContract = {
  agents: {
    list: listAgentsProcedure,
    markRead: markAgentReadProcedure,
    rename: renameAgentProcedure,
    uploadImage: uploadAgentImageProcedure,
    sendMessage: sendAgentMessageProcedure,
    interrupt: interruptAgentProcedure,
    launch: launchAgentProcedure,
    listSlashCommands: listAgentSlashCommandsProcedure,
    listFiles: listAgentFilesProcedure,
  },
  board: {
    getSettings: getBoardSettingsProcedure,
    listRecentErrors: listRecentErrorsProcedure,
  },
  conversations: {
    get: getConversationProcedure,
    listSessions: listConversationSessionsProcedure,
    getOutput: getConversationOutputProcedure,
    subscribe: subscribeConversationProcedure,
  },
  terminals: {
    readScreen: readTerminalScreenProcedure,
    watchScreen: watchTerminalScreenProcedure,
    resizeScreen: resizeTerminalScreenProcedure,
    sendScreenInput: sendTerminalScreenInputProcedure,
    pin: pinTerminalProcedure,
  },
  questions: {
    register: registerQuestionProcedure,
    wait: waitQuestionProcedure,
    cancel: cancelQuestionProcedure,
    list: listQuestionsProcedure,
    answer: answerQuestionProcedure,
  },
  alerts: {
    getPushConfig: getPushConfigProcedure,
    subscribePush: subscribePushProcedure,
    unsubscribePush: unsubscribePushProcedure,
    sendTestPush: sendTestPushProcedure,
    rotateVapid: rotateVapidProcedure,
    reportPresence: reportPresenceProcedure,
  },
  ci: {
    list: listCiProcedure,
  },
  issues: {
    list: listIssuesProcedure,
    get: getIssueProcedure,
  },
  quota: {
    list: listQuotaProcedure,
    forAgent: getAgentQuotaProcedure,
  },
  workGroups: {
    start: startWorkGroupProcedure,
    list: listWorkGroupsProcedure,
    get: getWorkGroupProcedure,
    checkDevice: checkWorkGroupDeviceProcedure,
    spawn: spawnWorkGroupProcedure,
    report: reportWorkGroupProcedure,
    setQueue: setWorkGroupQueueProcedure,
    wait: waitWorkGroupProcedure,
    waitAll: waitAllWorkGroupsProcedure,
    disband: disbandWorkGroupProcedure,
    merge: mergeWorkGroupProcedure,
    dispatch: dispatchWorkGroupsProcedure,
    reportDispatch: reportDispatchProcedure,
  },
  slots: {
    acquire: acquireSlotProcedure,
    release: releaseSlotProcedure,
    list: listSlotsProcedure,
  },
  side: {
    start: startSideTaskProcedure,
  },
  watchdog: {
    status: getWatchdogStatusProcedure,
    feedback: submitWatchdogFeedbackProcedure,
    stats: getWatchdogStatsProcedure,
  },
  events: {
    subscribe: subscribeEventsProcedure,
  },
  pairing: {
    create: createPairingProcedure,
    exchange: exchangePairingProcedure,
  },
  devices: {
    list: listDevicesProcedure,
    revoke: revokeDeviceProcedure,
  },
} as const;

export const BASE_CONTRACT_COMMON_SCHEMAS = {
  OwnerIdentity: { schema: OwnerIdentitySchema },
  Identity: { schema: IdentitySchema },
  BoardSettingsOutput: { schema: BoardSettingsOutputSchema },
  RecentErrorEntry: { schema: RecentErrorEntrySchema },
  ListRecentErrorsOutput: { schema: ListRecentErrorsOutputSchema },
  AgentSummary: { schema: AgentSummarySchema },
  ProjectSummary: { schema: ProjectSummarySchema },
  ProjectGroup: { schema: ProjectGroupSchema },
  ListAgentsOutput: { schema: ListAgentsOutputSchema },
  SubscribeEventsInput: { schema: SubscribeEventsInputSchema },
  SnapshotEvent: { schema: SnapshotEventSchema },
  AgentUpsertedEvent: { schema: AgentUpsertedEventSchema },
  AgentRemovedEvent: { schema: AgentRemovedEventSchema },
  AgentActivityEvent: { schema: AgentActivityEventSchema },
  TerminalUpsertedEvent: { schema: TerminalUpsertedEventSchema },
  TerminalRemovedEvent: { schema: TerminalRemovedEventSchema },
  ConversationUpdatedEvent: { schema: ConversationUpdatedEventSchema },
  BoardEvent: { schema: BoardEventSchema },
  Segment5BoardEvent: { schema: Segment5BoardEventSchema },
  MarkAgentReadInput: { schema: MarkAgentReadInputSchema },
  MarkAgentReadOutput: { schema: MarkAgentReadOutputSchema },
  DeviceSummary: { schema: DeviceSummarySchema },
  CreatePairingInput: { schema: CreatePairingInputSchema },
  CreatePairingOutput: { schema: CreatePairingOutputSchema },
  ExchangePairingInput: { schema: ExchangePairingInputSchema },
  ExchangePairingOutput: { schema: ExchangePairingOutputSchema },
  ListDevicesOutput: { schema: ListDevicesOutputSchema },
  RevokeDeviceInput: { schema: RevokeDeviceInputSchema },
  RevokeDeviceOutput: { schema: RevokeDeviceOutputSchema },
  ...SEGMENT3_COMMON_SCHEMAS,
  ...SEGMENT5_COMMON_SCHEMAS,
  ...ALERTS_COMMON_SCHEMAS,
  ...WORK_GROUPS_COMMON_SCHEMAS,
  ...SIDE_COMMON_SCHEMAS,
} as const;

const assembled = assembleContract(
  { contract: baseContract, commonSchemas: BASE_CONTRACT_COMMON_SCHEMAS },
  contractPartModules,
);

/** Sole unified contract router shared by backend, board, CLI, and OpenAPI spec (#917). */
export const contract = assembled.contract;
export const contractParts = assembled.parts;
export const CONTRACT_COMMON_SCHEMAS = assembled.commonSchemas;
export const CONTRACT_VERSION = computeContractVersion(contract);

export type Contract = typeof contract;
export type ContractInputs = InferContractRouterInputs<Contract>;
export type ContractOutputs = InferContractRouterOutputs<Contract>;
