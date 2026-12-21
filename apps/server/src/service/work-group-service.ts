import {
  ORCHESTRATION_MERGE_DEFAULTS, type AccountBindingEntry, type AcquireSlotInput, type AcquireSlotOutput, type AgentId, type AiProgramEntry,
  type CheckWorkGroupDeviceInput, type CheckWorkGroupDeviceOutput, type DisbandWorkGroupInput, type DisbandWorkGroupOutput,
  type DispatchWorkGroupsInput, type DispatchWorkGroupsOutput, type GetWorkGroupInput, type GetWorkGroupOutput, type Identity,
  type ListSlotsOutput, type ListWorkGroupsOutput, type MainAheadWatchEntry, type MergeWorkGroupInput, type MergeWorkGroupOutput,
  type OrchestrationLimits, type OrchestrationMergeConfig, type ProjectOverridesTable, type ReleaseSlotInput, type ReleaseSlotOutput,
  type ReportDispatchInput, type ReportDispatchOutput, type ReportWorkGroupInput, type ReportWorkGroupOutput, type RoleEntry,
  type SetWorkGroupQueueInput, type SetWorkGroupQueueOutput, type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type StartWorkGroupInput,
  type StartWorkGroupOutput, type WaitAllWorkGroupsInput, type WaitAllWorkGroupsOutput, type WaitWorkGroupInput, type WaitWorkGroupOutput,
  type WorkGroupDocGroupId, type WorkGroupMergeTaskRecord, type WorkflowNode,
} from "@orca-board/contract";
import { createGithubMergeAdapter, type GithubMergeAdapter } from "../adapters/github-merge.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrFactEvent, HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import type { QuotaService } from "./quota-service.ts";
import {
  checkDeviceWorkGroupAccess, checkDisbandWorkGroupAccess, checkForceReleaseAccess, checkGroupAccess, checkMergeWorkGroupAccess,
  checkSetWorkGroupQueueAccess, checkStartWorkGroupAccess, checkWaitAllWorkGroupsAccess, extractCallerDocGroupId,
  forbiddenError, isCallerGroupHolder, isValidMasterLeadTerminal, readEffectiveGroupRoles, resolvePermittedWaitAllGroupIds,
  type WorkGroupResult, type WorkGroupServiceError,
} from "./work-group-access.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { checkDispatchWorkGroupsAccess, dispatchWorkGroupsOp, runReportDispatchOp } from "./work-group-dispatch.ts";
import { createGeminiAppPreflightChecker, type GeminiAppPreflightChecker } from "./work-group-gemini-preflight.ts";
import { startWorkGroupWithDirectLead } from "./work-group-lead-launch.ts";
import { runMergeWorkGroupOp } from "./work-group-merge.ts";
import { WorkGroupMergeWatcher, type WorkGroupMergeWatcherDeps } from "./work-group-merge-watcher.ts";
import type { MergeMethodOverrideOrigin } from "./work-group-node-checks.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import type { QuoteSyncOutcome } from "./work-group-quote-sync-remote.ts";
import { normalizeStartIssueQueue, setWorkGroupQueueInDocs } from "./work-group-queue.ts";
import { reconcileWorkGroupFactEvent, reconcileWorkGroupSnapshot } from "./work-group-reconcile.ts";
import { runReportWorkGroupOp, runWaitWorkGroupOp } from "./work-group-report-ops.ts";
import { disbandWorkGroupInDocs, getWorkGroupFromDocs, listWorkGroupsFromDocs, startWorkGroupInDocs, type RosterOpContext } from "./work-group-roster-ops.ts";
import { acquireSlotInDoc, listSlotsFromDoc, releaseSlotInDoc } from "./work-group-slots.ts";
import { spawnWorkGroupRole } from "./work-group-spawn.ts";
import { checkWorkGroupDeviceImpl } from "./work-group-spawn-checks.ts";
import { probeGeminiAppLoggedIn } from "./work-group-spawn-wiring.ts";
import { WorkGroupSupervisor } from "./work-group-supervisor.ts";
import { buildMachineLookupFromViews, loadFreshMachineLookup } from "./work-group-terminal-address.ts";

export type { WorkGroupResult, WorkGroupServiceError };

export interface WorkGroupServiceOptions {
  readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort; readonly boardService: BoardService;
  readonly store: StoragePort; readonly configVersion: string; readonly roles?: readonly RoleEntry[]; readonly aiPrograms?: readonly AiProgramEntry[];
  readonly workflow?: readonly WorkflowNode[]; readonly accountBindings?: readonly AccountBindingEntry[]; readonly quotaService?: QuotaService;
  readonly supervisorLimits?: OrchestrationLimits; readonly mainAheadWatches?: readonly MainAheadWatchEntry[]; readonly projectResolver?: ProjectResolverPort;
  readonly githubMergeAdapter?: GithubMergeAdapter; readonly mergeConfig?: OrchestrationMergeConfig; readonly projectOverrides?: ProjectOverridesTable;
  readonly projectMergeMethodOrigins?: Readonly<Record<string, MergeMethodOverrideOrigin>>; readonly mergePollIntervalMs?: number;
  readonly quoteSync?: WorkGroupQuoteSync; readonly authService?: AuthService; readonly getApiBaseUrl?: () => string;
  readonly getRemoteApiBaseUrl?: () => string | null; readonly allowInsecureRemoteSpawnUrl?: boolean; readonly logger: ServerLogger; readonly now?: () => Date;
}

export interface WorkGroupService {
  startWorkGroup(identity: Identity, input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>>;
  listWorkGroups(identity: Identity): Promise<WorkGroupResult<ListWorkGroupsOutput>>;
  getWorkGroup(identity: Identity, input: GetWorkGroupInput): Promise<WorkGroupResult<GetWorkGroupOutput>>;
  checkDevice(identity: Identity, input: CheckWorkGroupDeviceInput): Promise<WorkGroupResult<CheckWorkGroupDeviceOutput>>;
  spawnWorkGroup(identity: Identity, input: SpawnWorkGroupInput): Promise<WorkGroupResult<SpawnWorkGroupOutput>>;
  reportWorkGroup(identity: Identity, input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>>;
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
  handleHerdrFactEvent(event: HerdrFactEvent): Promise<void>; close(): void;
}

class WorkGroupServiceImpl implements WorkGroupService {
  private readonly opts: WorkGroupServiceOptions; private readonly roles: readonly RoleEntry[];
  private readonly aiPrograms: readonly AiProgramEntry[]; private readonly workflow: readonly WorkflowNode[];
  private readonly accountBindings: readonly AccountBindingEntry[]; private readonly mergeConfig: OrchestrationMergeConfig;
  private readonly projectOverrides: ProjectOverridesTable; private readonly projectMergeMethodOrigins: Readonly<Record<string, MergeMethodOverrideOrigin>>;
  private readonly githubMergeAdapter: GithubMergeAdapter; private readonly cleanupTracker: WorkGroupCleanupTracker;
  private readonly geminiPreflight: GeminiAppPreflightChecker; private readonly mergeWatcherDeps: WorkGroupMergeWatcherDeps;
  private readonly mergeWatcher: WorkGroupMergeWatcher; private readonly supervisor: WorkGroupSupervisor;
  private readonly now: () => Date; private readonly waitListeners = new Map<WorkGroupDocGroupId, Set<() => void>>();
  private readonly activePendingSlotHolders = new Set<string>(); private readonly activeSpawningAgentIds = new Set<AgentId>();
  private readonly inFlightMergeEnqueues = new Map<string, Promise<WorkGroupResult<WorkGroupMergeTaskRecord | MergeWorkGroupOutput>>>();
  private localCoreId: string | null = null; private closed = false;

  constructor(options: WorkGroupServiceOptions) {
    this.opts = options; this.roles = options.roles ?? []; this.aiPrograms = options.aiPrograms ?? [];
    this.workflow = options.workflow ?? []; this.accountBindings = options.accountBindings ?? [];
    this.mergeConfig = options.mergeConfig ?? { ...ORCHESTRATION_MERGE_DEFAULTS };
    this.projectOverrides = options.projectOverrides ?? []; this.projectMergeMethodOrigins = options.projectMergeMethodOrigins ?? {};
    this.githubMergeAdapter = options.githubMergeAdapter ?? createGithubMergeAdapter(); this.now = options.now ?? (() => new Date());
    const authOpt = options.authService !== undefined ? { authService: options.authService } : {};
    this.cleanupTracker = new WorkGroupCleanupTracker({ herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch, ...authOpt, logger: options.logger });
    this.geminiPreflight = createGeminiAppPreflightChecker({ client: options.herdrClient, dispatch: options.herdrDispatch, isGeminiLoggedIn: ({ machine }) => probeGeminiAppLoggedIn(options.herdrClient, machine) });
    const pollOpt = options.mergePollIntervalMs !== undefined ? { mergePollIntervalMs: options.mergePollIntervalMs } : {};
    this.mergeWatcherDeps = { herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch, boardService: options.boardService, store: options.store, githubMergeAdapter: this.githubMergeAdapter, mergeConfig: this.mergeConfig, ...pollOpt, logger: options.logger, now: this.now, onReportAdvanced: (gid) => { this.notifyWaiters(gid); } };
    this.mergeWatcher = new WorkGroupMergeWatcher(this.mergeWatcherDeps);
    this.supervisor = new WorkGroupSupervisor({ herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch, boardService: options.boardService, store: options.store, roles: this.roles, aiPrograms: this.aiPrograms, accountBindings: this.accountBindings, ...(options.quotaService !== undefined ? { quotaService: options.quotaService } : {}), ...(options.supervisorLimits !== undefined ? { limits: options.supervisorLimits } : {}), ...(options.mainAheadWatches !== undefined ? { mainAheadWatches: options.mainAheadWatches } : {}), getLocalCoreId: () => this.effectiveLocalCoreId(), logger: options.logger, now: this.now });
  }

  private opContext(): RosterOpContext {
    return {
      herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService, store: this.opts.store,
      configVersion: this.opts.configVersion, pinnedTables: { roles: [...this.roles], aiPrograms: [...this.aiPrograms], workflow: [...this.workflow] },
      nowIso: this.now().toISOString(),
    };
  }

  private slotDeps() { return { herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch }; }
  private freshMachineLookup() { return loadFreshMachineLookup(this.opContext()); }
  private effectiveLocalCoreId(): string | null { return this.localCoreId ?? this.opts.boardService.getLocalCoreId?.() ?? null; }
  private authOpt() { return this.opts.authService !== undefined ? { authService: this.opts.authService } : {}; }
  private reconcileDeps() {
    return {
      herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService,
      store: this.opts.store, ...this.authOpt(), cleanupTracker: this.cleanupTracker,
      activePendingSlotHolders: this.activePendingSlotHolders, activeSpawningAgentIds: this.activeSpawningAgentIds,
      logger: this.opts.logger, now: this.now, onReportAdvanced: (gid: WorkGroupDocGroupId) => { this.notifyWaiters(gid); },
    };
  }
  private notifyWaiters(groupId: WorkGroupDocGroupId): void {
    const listeners = this.waitListeners.get(groupId);
    if (listeners !== undefined) for (const fn of [...listeners]) fn();
    this.supervisor.triggerEventPatrol();
  }
  private async wrapCall<T>(fn: () => Promise<WorkGroupResult<T>>): Promise<WorkGroupResult<T>> {
    try { return await fn(); } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.opts.logger.warn("work_group_service_error", { error: message });
      return { ok: false, code: "BACKEND_UNAVAILABLE", message };
    }
  }
  private launchDeps() {
    const ctx = this.opContext();
    return {
      ctx, herdrClient: ctx.herdrClient, herdrDispatch: ctx.herdrDispatch, boardService: ctx.boardService, store: ctx.store,
      ...this.authOpt(), cleanupTracker: this.cleanupTracker, roles: this.roles, aiPrograms: this.aiPrograms,
      accountBindings: this.accountBindings, localCoreId: this.effectiveLocalCoreId(),
      getApiBaseUrl: this.opts.getApiBaseUrl ?? (() => ""), logger: this.opts.logger, nowIso: ctx.nowIso,
    };
  }
  startWorkGroup(identity: Identity, input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>> {
    const denied = checkStartWorkGroupAccess(identity, input.projectId, this.roles);
    if (denied !== null) return Promise.resolve(denied);
    const normalizedQueue = normalizeStartIssueQueue(input.issueNumber, input.issueQueue);
    if (!normalizedQueue.ok) return Promise.resolve({ ok: false, code: "INVALID_INPUT", field: "issueQueue", message: normalizedQueue.message });
    return this.wrapCall(async () => {
      if (input.leadTerminalId === undefined) return startWorkGroupWithDirectLead(this.launchDeps(), input);
      const ctx = this.opContext();
      const listed = await this.opts.herdrClient.listTerminals(true);
      const machineCtx = buildMachineLookupFromViews({ ...ctx, machines: listed.machines });
      if (!isValidMasterLeadTerminal(input.leadTerminalId, listed.terminals, machineCtx)) return { ok: false, code: "INVALID_INPUT", field: "leadTerminalId" };
      return { ok: true, output: await startWorkGroupInDocs(ctx, { projectId: input.projectId, issueNumber: input.issueNumber, leadTerminalId: input.leadTerminalId }, normalizedQueue.issueQueue) };
    });
  }
  dispatchWorkGroups(identity: Identity, input: DispatchWorkGroupsInput): Promise<WorkGroupResult<DispatchWorkGroupsOutput>> {
    const denied = checkDispatchWorkGroupsAccess(identity, input.projectId);
    return denied !== null ? Promise.resolve(denied) : this.wrapCall(() => dispatchWorkGroupsOp(this.launchDeps(), input));
  }
  reportDispatch(identity: Identity, input: ReportDispatchInput): Promise<WorkGroupResult<ReportDispatchOutput>> {
    return this.wrapCall(() => runReportDispatchOp(this.launchDeps(), identity, input));
  }
  listWorkGroups(identity: Identity): Promise<WorkGroupResult<ListWorkGroupsOutput>> {
    return this.wrapCall(async () => {
      if (identity.kind === "owner") return { ok: true, output: await listWorkGroupsFromDocs(this.opContext()) };
      const docGroupId = extractCallerDocGroupId(identity);
      if (docGroupId === null) return { ok: true, output: { workGroups: [] } };
      const own = await getWorkGroupFromDocs(this.opContext(), docGroupId);
      return { ok: true, output: { workGroups: own !== null ? [own.workGroup] : [] } };
    });
  }
  getWorkGroup(identity: Identity, input: GetWorkGroupInput): Promise<WorkGroupResult<GetWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.get");
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(async () => {
      const output = await getWorkGroupFromDocs(this.opContext(), input.groupId);
      return output !== null ? { ok: true, output } : { ok: false, code: "INVALID_INPUT", field: "groupId" };
    });
  }
  checkDevice(identity: Identity, input: CheckWorkGroupDeviceInput): Promise<WorkGroupResult<CheckWorkGroupDeviceOutput>> {
    const denied = checkDeviceWorkGroupAccess(identity, this.roles);
    return denied !== null ? Promise.resolve(denied) : this.wrapCall(() => checkWorkGroupDeviceImpl(this.opContext(), input));
  }
  private buildSpawnDeps(identity: Identity) {
    const base = this.launchDeps();
    return {
      ...base.ctx, ...base, activePendingSlotHolders: this.activePendingSlotHolders,
      activeSpawningAgentIds: this.activeSpawningAgentIds, callerIdentity: identity, workflow: this.workflow,
      projectOverrides: this.projectOverrides, projectMergeMethodOrigins: this.projectMergeMethodOrigins, geminiPreflight: this.geminiPreflight,
      ...(this.opts.quoteSync !== undefined ? { quoteSync: this.opts.quoteSync } : {}),
      ...(this.opts.getRemoteApiBaseUrl !== undefined ? { getRemoteApiBaseUrl: this.opts.getRemoteApiBaseUrl } : {}),
      ...(this.opts.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: this.opts.allowInsecureRemoteSpawnUrl } : {}),
    };
  }
  spawnWorkGroup(identity: Identity, input: SpawnWorkGroupInput): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.spawn");
    return denied !== null ? Promise.resolve(denied) : this.wrapCall(() => spawnWorkGroupRole(this.buildSpawnDeps(identity), input));
  }

  private async checkSpawnerPermission(
    identity: Identity, groupId: WorkGroupDocGroupId,
    check: (id: Identity, gid: WorkGroupDocGroupId, roles: readonly RoleEntry[]) => WorkGroupServiceError | null,
  ): Promise<WorkGroupServiceError | null> {
    if (identity.kind === "owner") return null;
    return check(identity, groupId, await readEffectiveGroupRoles(this.opts.herdrClient, groupId, this.roles));
  }

  disbandWorkGroup(identity: Identity, input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>> {
    const groupDenied = checkGroupAccess(identity, input.groupId, "workGroups.disband");
    if (groupDenied !== null) return Promise.resolve(groupDenied);
    return this.wrapCall(async () => {
      const denied = await this.checkSpawnerPermission(identity, input.groupId, checkDisbandWorkGroupAccess);
      if (denied !== null) return denied;
      const onCleanupGroup = (refs: readonly string[], ctx: Parameters<WorkGroupCleanupTracker["cleanupGroup"]>[2], members: Parameters<WorkGroupCleanupTracker["cleanupGroup"]>[3]) =>
        this.cleanupTracker.cleanupGroup(input.groupId, refs, ctx, members);
      await this.mergeWatcher.cleanupGroup(input.groupId);
      return { ok: true, output: await disbandWorkGroupInDocs(this.opContext(), { groupId: input.groupId, force: input.force, onCleanupGroup }) };
    });
  }

  mergeWorkGroup(identity: Identity, input: MergeWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<MergeWorkGroupOutput>> {
    const groupDenied = checkGroupAccess(identity, input.groupId, "workGroups.merge");
    if (groupDenied !== null) return Promise.resolve(groupDenied);
    return this.wrapCall(async () => {
      const denied = await this.checkSpawnerPermission(identity, input.groupId, checkMergeWorkGroupAccess);
      if (denied !== null) return denied;
      return runMergeWorkGroupOp({
        herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch,
        ...(this.opts.projectResolver !== undefined ? { projectResolver: this.opts.projectResolver } : {}),
        githubMergeAdapter: this.githubMergeAdapter, mergeConfig: this.mergeConfig,
        projectOverrides: this.projectOverrides, projectMergeMethodOrigins: this.projectMergeMethodOrigins,
        watcher: this.mergeWatcher, watcherDeps: this.mergeWatcherDeps, inFlightEnqueues: this.inFlightMergeEnqueues, now: this.now,
      }, input, signal);
    });
  }

  private reportWaitDeps() {
    return { ctx: this.opContext(), herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, waitListeners: this.waitListeners, notifyWaiters: (gid: WorkGroupDocGroupId) => { this.notifyWaiters(gid); } };
  }
  reportWorkGroup(identity: Identity, input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.report");
    return denied !== null ? Promise.resolve(denied) : this.wrapCall(() => runReportWorkGroupOp(this.reportWaitDeps(), input));
  }
  setWorkGroupQueue(identity: Identity, input: SetWorkGroupQueueInput): Promise<WorkGroupResult<SetWorkGroupQueueOutput>> {
    const groupDenied = checkGroupAccess(identity, input.groupId, "workGroups.setQueue");
    if (groupDenied !== null) return Promise.resolve(groupDenied);
    return this.wrapCall(async () => (await this.checkSpawnerPermission(identity, input.groupId, checkSetWorkGroupQueueAccess)) ?? setWorkGroupQueueInDocs(this.opContext(), input));
  }
  waitWorkGroup(identity: Identity, input: WaitWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.wait");
    return denied !== null ? Promise.resolve(denied) : this.wrapCall(() => runWaitWorkGroupOp(this.reportWaitDeps(), input, signal));
  }

  waitAllWorkGroups(identity: Identity, input: WaitAllWorkGroupsInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitAllWorkGroupsOutput>> {
    const denied = checkWaitAllWorkGroupsAccess(identity, this.roles);
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(async () => ({ ok: true, output: await this.supervisor.waitAll({ timeoutSeconds: input.timeoutSeconds, includeMainAhead: input.includeMainAhead, requestedGroupIds: input.groupIds, resolvePermittedGroupIds: (rosters) => resolvePermittedWaitAllGroupIds(identity, rosters) }, signal) }));
  }

  private async checkSlotHolder(identity: Identity, holder: string, procedure: string): Promise<WorkGroupServiceError | null> {
    if (identity.kind !== "role") return null;
    return (await isCallerGroupHolder({ ...this.opContext(), identity, holder })) ? null : forbiddenError(identity, procedure);
  }
  acquireSlot(identity: Identity, input: AcquireSlotInput): Promise<WorkGroupResult<AcquireSlotOutput>> {
    if (identity.kind === "standalone_agent") return Promise.resolve(forbiddenError(identity, "slots.acquire"));
    return this.wrapCall(async () => (await this.checkSlotHolder(identity, input.holder, "slots.acquire")) ?? { ok: true, output: await acquireSlotInDoc(this.slotDeps(), input, await this.freshMachineLookup()) });
  }
  releaseSlot(identity: Identity, input: ReleaseSlotInput): Promise<WorkGroupResult<ReleaseSlotOutput>> {
    if (input.force === true) { const denied = checkForceReleaseAccess(identity, this.roles); if (denied !== null) return Promise.resolve(denied); }
    return this.wrapCall(async () => {
      const denied = await this.checkSlotHolder(identity, input.holder, "slots.release"); if (denied !== null) return denied;
      const outcome = await releaseSlotInDoc(this.slotDeps(), input, await this.freshMachineLookup());
      return outcome.ok ? { ok: true, output: outcome.output } : { ok: false, code: "INVALID_INPUT", field: "force" };
    });
  }

  listSlots(identity: Identity): Promise<WorkGroupResult<ListSlotsOutput>> {
    if (identity.kind === "standalone_agent") return Promise.resolve(forbiddenError(identity, "slots.list"));
    return this.wrapCall(async () => ({ ok: true, output: await listSlotsFromDoc(this.opts.herdrClient, await this.freshMachineLookup()) }));
  }
  async removeMachineQuoteSnapshot(machine: string): Promise<QuoteSyncOutcome> {
    if (this.opts.quoteSync === undefined) return this.logQuoteSnapshotFailure(machine, "Quote snapshot sync service is unavailable");
    try { const outcome = await this.opts.quoteSync.removeMachineQuoteSnapshot(machine); return outcome.ok ? outcome : this.logQuoteSnapshotFailure(machine, outcome.reason); }
    catch (err: unknown) { return this.logQuoteSnapshotFailure(machine, err instanceof Error ? err.message : String(err)); }
  }
  private logQuoteSnapshotFailure(machine: string, reason: string): QuoteSyncOutcome {
    this.opts.logger.warn("work_group_quote_snapshot_remove_failed", { machine, reason }); return { ok: false, reason };
  }
  private isClosed(): boolean { return this.closed; }
  async handleHerdrSnapshot(snapshot: HerdrSnapshotPayload): Promise<void> {
    if (this.isClosed()) return;
    if (snapshot.localCore !== undefined) this.localCoreId = snapshot.localCore.id;
    await reconcileWorkGroupSnapshot(this.reconcileDeps(), snapshot);
    if (!this.isClosed()) { await this.mergeWatcher.recoverFromDoc(); this.supervisor.triggerEventPatrol(); }
  }
  async handleHerdrFactEvent(event: HerdrFactEvent): Promise<void> {
    if (this.isClosed()) return;
    await reconcileWorkGroupFactEvent(this.reconcileDeps(), event);
    if (!this.isClosed() && (event.type === "status" || event.type === "finished" || event.type === "removed" || event.type === "labels")) this.supervisor.triggerEventPatrol();
  }
  close(): void {
    this.closed = true; this.mergeWatcher.close(); this.supervisor.close(); this.opts.quoteSync?.close();
    for (const set of this.waitListeners.values()) for (const fn of [...set]) fn();
    this.waitListeners.clear();
  }
}

export function createWorkGroupService(options: WorkGroupServiceOptions): WorkGroupService { return new WorkGroupServiceImpl(options); }
