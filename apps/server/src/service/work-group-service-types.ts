import type {
  AccountBindingEntry, AcquireSlotInput, AcquireSlotOutput, AiProgramEntry,
  CheckWorkGroupDeviceInput, CheckWorkGroupDeviceOutput, DisbandWorkGroupInput, DisbandWorkGroupOutput,
  DispatchWorkGroupsInput, DispatchWorkGroupsOutput, GetWorkGroupInput, GetWorkGroupOutput, Identity,
  ListSlotsOutput, ListWorkGroupsOutput, MainAheadWatchEntry, MergeWorkGroupInput, MergeWorkGroupOutput,
  OrchestrationLimits, OrchestrationMergeConfig, ProjectOverridesTable, ReleaseSlotInput, ReleaseSlotOutput,
  ReportDispatchInput, ReportDispatchOutput, ReportWorkGroupInput, ReportWorkGroupOutput, RoleEntry,
  SetWorkGroupQueueInput, SetWorkGroupQueueOutput, SpawnWorkGroupInput, SpawnWorkGroupOutput,
  StartSideTaskInput, StartSideTaskOutput, StartWorkGroupInput, StartWorkGroupOutput, WaitAllWorkGroupsInput, WaitAllWorkGroupsOutput,
  WaitWorkGroupInput, WaitWorkGroupOutput, WorkflowNode,
} from "@orca-board/contract";
import type { KnownCommandRule } from "../adapters/config-schema.ts";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrFactEvent, HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import type { BoardEventBus } from "./event-bus.ts";
import type { QuotaService } from "./quota-service.ts";
import type { WatchdogService } from "./watchdog-service.ts";
import type { WorkGroupResult } from "./work-group-access.ts";
import type { DesktopRegistryPath } from "./work-group-desktop-registry.ts";
import type { MergeMethodOverrideOrigin } from "./work-group-node-checks.ts";
import type { LiveOrchestrationTables } from "./orchestration-config-holder.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import type { QuoteSyncOutcome } from "./work-group-quote-sync-remote.ts";
import type { WatchdogNotificationLedger } from "./watchdog-notification-ledger.ts";
import type { WatchdogPushNotice } from "./watchdog-patrol.ts";
import type { WatchdogSessionEndReason } from "./watchdog-session-end.ts";

export interface WorkGroupServiceOptions {
  readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService; readonly store: StoragePort; readonly configVersion: string;
  readonly roles?: readonly RoleEntry[]; readonly aiPrograms?: readonly AiProgramEntry[];
  readonly workflow?: readonly WorkflowNode[]; readonly accountBindings?: readonly AccountBindingEntry[];
  /** 当前生效的编排配置；给了就以它为准，上面的版本号和四张表不再看。每次操作开头取一次，用到底。 */
  readonly getOrchestration?: () => LiveOrchestrationTables;
  readonly quotaService?: QuotaService; readonly supervisorLimits?: OrchestrationLimits;
  readonly knownCommands?: readonly KnownCommandRule[];
  readonly mainAheadWatches?: readonly MainAheadWatchEntry[]; readonly projectResolver?: ProjectResolverPort; readonly githubMergeAdapter?: GithubMergeAdapter;
  readonly mergeConfig?: OrchestrationMergeConfig; readonly projectOverrides?: ProjectOverridesTable;
  readonly projectMergeMethodOrigins?: Readonly<Record<string, MergeMethodOverrideOrigin>>;
  /** 只有上报标签时，占位进收件箱后等多久才叫醒负责人（毫秒）。 */
  readonly reportLabelWakeDelayMs?: number;
  /** 各台机器上桌面工人注册表的路径；不给就不碰注册表。 */
  readonly desktopRegistryPath?: DesktopRegistryPath;
  /** 关人留底时现查对话编号。 */
  readonly sessionLocator?: SessionLocatorPort;
  readonly mergePollIntervalMs?: number; readonly quoteSync?: WorkGroupQuoteSync; readonly authService?: AuthService; readonly stateDir?: string;
  readonly getApiBaseUrl?: () => string; readonly getRemoteApiBaseUrl?: () => string | null;
  /** 收件箱变了往看板推；不给就不推。 */
  readonly eventBus?: Pick<BoardEventBus, "publishInboxChanged">;
  readonly notificationLedger?: WatchdogNotificationLedger;
  readonly allowInsecureRemoteSpawnUrl?: boolean; readonly logger: ServerLogger; readonly now?: () => Date;
}

export interface WorkGroupService {
  readonly watchdog: WatchdogService;
  startWorkGroup(identity: Identity, input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>>;
  listWorkGroups(identity: Identity): Promise<WorkGroupResult<ListWorkGroupsOutput>>;
  getWorkGroup(identity: Identity, input: GetWorkGroupInput): Promise<WorkGroupResult<GetWorkGroupOutput>>;
  checkDevice(identity: Identity, input: CheckWorkGroupDeviceInput): Promise<WorkGroupResult<CheckWorkGroupDeviceOutput>>;
  spawnWorkGroup(identity: Identity, input: SpawnWorkGroupInput): Promise<WorkGroupResult<SpawnWorkGroupOutput>>;
  startSideTask(identity: Identity, input: StartSideTaskInput): Promise<WorkGroupResult<StartSideTaskOutput>>;
  reportWorkGroup(identity: Identity, input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>>;
  /** 字段不齐、没进 `reportWorkGroup` 就被退回的上报：撤掉它的占位。认不出、或不是本组凭证的不动。 */
  withdrawRefusedReport(identity: Identity, rawInput: unknown): Promise<WorkGroupResult<undefined>>;
  setWorkGroupQueue(identity: Identity, input: SetWorkGroupQueueInput): Promise<WorkGroupResult<SetWorkGroupQueueOutput>>;
  waitWorkGroup(identity: Identity, input: WaitWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitWorkGroupOutput>>;
  waitAllWorkGroups(identity: Identity, input: WaitAllWorkGroupsInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitAllWorkGroupsOutput>>;
  disbandWorkGroup(identity: Identity, input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>>;
  mergeWorkGroup(identity: Identity, input: MergeWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<MergeWorkGroupOutput>>;
  dispatchWorkGroups(identity: Identity, input: DispatchWorkGroupsInput): Promise<WorkGroupResult<DispatchWorkGroupsOutput>>;
  reportDispatch(identity: Identity, input: ReportDispatchInput): Promise<WorkGroupResult<ReportDispatchOutput>>;
  acquireSlot(identity: Identity, input: AcquireSlotInput): Promise<WorkGroupResult<AcquireSlotOutput>>;
  releaseSlot(identity: Identity, input: ReleaseSlotInput): Promise<WorkGroupResult<ReleaseSlotOutput>>;
  listSlots(identity: Identity): Promise<WorkGroupResult<ListSlotsOutput>>;
  removeMachineQuoteSnapshot(machine: string): Promise<QuoteSyncOutcome>;
  handleHerdrSnapshot(snapshot: HerdrSnapshotPayload): Promise<void>;
  handleHerdrFactEvent(event: HerdrFactEvent): Promise<void>;
  recordSessionEnd?(terminalId: string, reason: WatchdogSessionEndReason): void;
  getSessionEndReason?(terminalId: string): WatchdogSessionEndReason | null;
  shouldSuppressHelperDialogPush?(terminalId: string, waitingKind: string | null): boolean;
  setOwnerPush?(push: (notice: WatchdogPushNotice) => Promise<boolean>): void;
  close(): void;
}
