import {
  ORCHESTRATION_MERGE_DEFAULTS, type AccountBindingEntry, type AcquireSlotInput, type AcquireSlotOutput, type AgentId, type AiProgramEntry,
  type CheckWorkGroupDeviceInput, type CheckWorkGroupDeviceOutput, type DisbandWorkGroupInput, type DisbandWorkGroupOutput,
  type DispatchWorkGroupsInput, type DispatchWorkGroupsOutput, type GetWorkGroupInput, type GetWorkGroupOutput, type Identity,
  type ListSlotsOutput, type ListWorkGroupsOutput, type MergeWorkGroupInput, type MergeWorkGroupOutput, type OrchestrationMergeConfig,
  type ProjectOverridesTable, type ReleaseSlotInput, type ReleaseSlotOutput, type ReportDispatchInput, type ReportDispatchOutput,
  type ReportWorkGroupInput, type ReportWorkGroupOutput, type RoleEntry, type SetWorkGroupQueueInput, type SetWorkGroupQueueOutput,
  type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type StartSideTaskInput, type StartSideTaskOutput, type StartWorkGroupInput, type StartWorkGroupOutput,
  type WaitAllWorkGroupsInput, type WaitAllWorkGroupsOutput, type WaitWorkGroupInput, type WaitWorkGroupOutput,
  type WorkGroupDocGroupId, type WorkGroupMergeTaskRecord, type WorkflowNode,
} from "@orca-board/contract";
import { createGithubMergeAdapter, type GithubMergeAdapter } from "../adapters/github-merge.ts";
import type { HerdrFactEvent, HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import { createWatchdogService, type WatchdogService } from "./watchdog-service.ts";
import {
  checkDeviceWorkGroupAccess, checkDisbandWorkGroupAccess, checkForceReleaseAccess, checkGroupAccess, checkMergeWorkGroupAccess,
  checkSetWorkGroupQueueAccess, checkStartWorkGroupAccess, checkWaitAllWorkGroupsAccess, extractCallerDocGroupId,
  forbiddenError, isCallerGroupHolder, isValidMasterLeadTerminal, readEffectiveGroupRoles, resolvePermittedWaitAllGroupIds,
  type WorkGroupResult, type WorkGroupServiceError,
} from "./work-group-access.ts";
import { createAccountSelectionRuntime, type AccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { removeMachineQuoteSnapshotWithLog, WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { checkDispatchWorkGroupsAccess, dispatchWorkGroupsOp, runReportDispatchOp } from "./work-group-dispatch.ts";
import { createGeminiAppPreflightChecker, type GeminiAppPreflightChecker } from "./work-group-gemini-preflight.ts";
import { startWorkGroupWithDirectLead, type BaseTerminalFlight } from "./work-group-lead-launch.ts";
import { checkAsksBeforeDisband } from "./work-group-asks-read.ts";
import { connectInboxPush } from "./work-group-inbox-changes.ts";
import { runMergeWorkGroupOp } from "./work-group-merge.ts";
import { WorkGroupMergeWatcher, type WorkGroupMergeWatcherDeps } from "./work-group-merge-watcher.ts";
import type { MergeMethodOverrideOrigin } from "./work-group-node-checks.ts";
import type { QuoteSyncOutcome } from "./work-group-quote-sync-remote.ts";
import { normalizeStartIssueQueue, setWorkGroupQueueInDocs } from "./work-group-queue.ts";
import { reapMergedIssueResources } from "./work-group-reap.ts";
import { reconcileWorkGroupFactEvent, reconcileWorkGroupSnapshot, scheduleWorkGroupBoardContextRefresh } from "./work-group-reconcile.ts";
import { runReportWorkGroupOp, runWaitWorkGroupOp, runWithdrawRefusedReportOp } from "./work-group-report-ops.ts";
import { disbandWorkGroupInDocs, getWorkGroupFromDocs, listWorkGroupsFromDocs, startWorkGroupInDocs, type RosterOpContext } from "./work-group-roster-ops.ts";
import { startSideTaskOp } from "./work-group-side.ts";
import { acquireSlotInDoc, listSlotsFromDoc, releaseSlotInDoc } from "./work-group-slots.ts";
import { spawnWorkGroupRole } from "./work-group-spawn.ts";
import { checkWorkGroupDeviceImpl } from "./work-group-spawn-checks.ts";
import { probeGeminiAppLoggedIn } from "./work-group-spawn-wiring.ts";
import { WorkGroupSupervisor } from "./work-group-supervisor.ts";
import type { WorkGroupService, WorkGroupServiceOptions } from "./work-group-service-types.ts";
import { buildMachineLookupFromViews, loadFreshMachineLookup } from "./work-group-terminal-address.ts";

export type { WorkGroupResult, WorkGroupService, WorkGroupServiceError, WorkGroupServiceOptions };

class WorkGroupServiceImpl implements WorkGroupService {
  private readonly opts: WorkGroupServiceOptions; private readonly roles: readonly RoleEntry[];
  private readonly aiPrograms: readonly AiProgramEntry[]; private readonly workflow: readonly WorkflowNode[];
  private readonly accountBindings: readonly AccountBindingEntry[]; private readonly mergeConfig: OrchestrationMergeConfig;
  private readonly projectOverrides: ProjectOverridesTable; private readonly projectMergeMethodOrigins: Readonly<Record<string, MergeMethodOverrideOrigin>>;
  private readonly githubMergeAdapter: GithubMergeAdapter; private readonly cleanupTracker: WorkGroupCleanupTracker;
  private readonly accountRuntime: AccountSelectionRuntime;
  private readonly geminiPreflight: GeminiAppPreflightChecker; private readonly mergeWatcherDeps: WorkGroupMergeWatcherDeps;
  private readonly mergeWatcher: WorkGroupMergeWatcher; private readonly supervisor: WorkGroupSupervisor; readonly watchdog: WatchdogService;
  private readonly now: () => Date; private readonly waitListeners = new Map<WorkGroupDocGroupId, Set<() => void>>();
  private readonly activePendingSlotHolders = new Set<string>(); private readonly activeSpawningAgentIds = new Set<AgentId>();
  private readonly inFlightMergeEnqueues = new Map<string, Promise<WorkGroupResult<WorkGroupMergeTaskRecord | MergeWorkGroupOutput>>>();
  private readonly baseTerminalFlight: BaseTerminalFlight = { current: null };
  private localCoreId: string | null = null; private closed = false; private readonly closing = new AbortController();

  constructor(options: WorkGroupServiceOptions) {
    this.opts = options; connectInboxPush(options, this.closing.signal); this.roles = options.roles ?? []; this.aiPrograms = options.aiPrograms ?? [];
    this.workflow = options.workflow ?? []; this.accountBindings = options.accountBindings ?? [];
    this.mergeConfig = options.mergeConfig ?? { ...ORCHESTRATION_MERGE_DEFAULTS };
    this.projectOverrides = options.projectOverrides ?? []; this.projectMergeMethodOrigins = options.projectMergeMethodOrigins ?? {};
    this.githubMergeAdapter = options.githubMergeAdapter ?? createGithubMergeAdapter(); this.now = options.now ?? (() => new Date());
    const authOpt = options.authService !== undefined ? { authService: options.authService } : {};
    this.accountRuntime = createAccountSelectionRuntime({ herdrClient: options.herdrClient, quotaService: options.quotaService, limits: options.supervisorLimits, logger: options.logger, now: () => this.now().getTime() });
    this.cleanupTracker = new WorkGroupCleanupTracker({ herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch, ...authOpt, logger: options.logger });
    this.geminiPreflight = createGeminiAppPreflightChecker({ client: options.herdrClient, dispatch: options.herdrDispatch, isGeminiLoggedIn: ({ machine }) => probeGeminiAppLoggedIn(options.herdrClient, machine) });
    const pollOpt = options.mergePollIntervalMs !== undefined ? { mergePollIntervalMs: options.mergePollIntervalMs } : {};
    this.mergeWatcherDeps = { herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch, boardService: options.boardService, store: options.store, githubMergeAdapter: this.githubMergeAdapter, mergeConfig: this.mergeConfig, ...pollOpt, logger: options.logger, now: this.now, onReportAdvanced: (gid) => { this.notifyWaiters(gid); }, onActiveMergesChanged: (tasks) => { options.boardService.updateActiveMergeTasks?.(tasks); }, onMergedIssue: (gid) => this.reapIssueSafe(gid) };
    this.mergeWatcher = new WorkGroupMergeWatcher(this.mergeWatcherDeps); this.watchdog = createWatchdogService({ store: options.store, readPatrolStatus: () => this.supervisor.readStatus(), logger: options.logger, now: this.now });
    this.supervisor = new WorkGroupSupervisor({ herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch, boardService: options.boardService, store: options.store, roles: this.roles, aiPrograms: this.aiPrograms, accountBindings: this.accountBindings, ...(options.quotaService !== undefined ? { quotaService: options.quotaService } : {}), ...(options.authService !== undefined ? { authService: options.authService } : {}), ...(options.supervisorLimits !== undefined ? { limits: options.supervisorLimits } : {}), ...(options.mainAheadWatches !== undefined ? { mainAheadWatches: options.mainAheadWatches } : {}), getLocalCoreId: () => this.effectiveLocalCoreId(), accountRuntime: this.accountRuntime, cleanupTracker: this.cleanupTracker, ...(options.getApiBaseUrl !== undefined ? { getApiBaseUrl: options.getApiBaseUrl } : {}), logger: options.logger, now: this.now });
  }

  private opContext(): RosterOpContext {
    return {
      herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService, store: this.opts.store,
      configVersion: this.opts.configVersion, pinnedTables: { roles: [...this.roles], aiPrograms: [...this.aiPrograms], workflow: [...this.workflow] },
      logger: this.opts.logger, nowIso: this.now().toISOString(), ...(this.opts.desktopRegistryPath !== undefined ? { desktopRegistryPath: this.opts.desktopRegistryPath } : {}),
    };
  }

  private slotDeps() { return { herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch }; }
  private freshMachineLookup() { return loadFreshMachineLookup(this.opContext()); }
  private effectiveLocalCoreId(): string | null { return this.localCoreId ?? this.opts.boardService.getLocalCoreId?.() ?? null; }

  private reconcileDeps() {
    return {
      herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService,
      store: this.opts.store, ...(this.opts.authService !== undefined ? { authService: this.opts.authService } : {}),
      cleanupTracker: this.cleanupTracker, activePendingSlotHolders: this.activePendingSlotHolders, activeSpawningAgentIds: this.activeSpawningAgentIds,
      logger: this.opts.logger, now: this.now, onReportAdvanced: (gid: WorkGroupDocGroupId) => { this.notifyWaiters(gid); },
      closeSignal: this.closing.signal, ...(this.opts.reportLabelWakeDelayMs !== undefined ? { reportLabelWakeDelayMs: this.opts.reportLabelWakeDelayMs } : {}),
    };
  }

  private notifyWaiters(groupId: WorkGroupDocGroupId): void {
    const listeners = this.waitListeners.get(groupId);
    if (listeners !== undefined) for (const fn of [...listeners]) fn();
    this.supervisor.triggerEventPatrol();
    scheduleWorkGroupBoardContextRefresh({ herdrClient: this.opts.herdrClient, boardService: this.opts.boardService, logger: this.opts.logger });
  }

  private async reapIssueSafe(groupId: WorkGroupDocGroupId, completedIssue?: number): Promise<void> {
    try {
      await reapMergedIssueResources({ herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService, store: this.opts.store, ...(this.opts.authService !== undefined ? { authService: this.opts.authService } : {}), logger: this.opts.logger, nowIso: this.now().toISOString() }, { groupId, ...(completedIssue !== undefined ? { completedIssue } : {}) });
    } catch (err: unknown) {
      this.opts.logger.warn("work_group_reap_failed", { groupId, ...(completedIssue !== undefined ? { completedIssue } : {}), error: err instanceof Error ? err.message : String(err) });
    }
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
      ctx, herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch,
      boardService: this.opts.boardService, store: this.opts.store,
      ...(this.opts.authService !== undefined ? { authService: this.opts.authService } : {}),
      cleanupTracker: this.cleanupTracker, baseTerminalFlight: this.baseTerminalFlight,
      roles: this.roles, aiPrograms: this.aiPrograms, accountBindings: this.accountBindings,
      localCoreId: this.effectiveLocalCoreId(), getApiBaseUrl: this.opts.getApiBaseUrl ?? (() => ""),
      logger: this.opts.logger, nowIso: ctx.nowIso,
    };
  }

  startWorkGroup(identity: Identity, input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>> {
    const denied = checkStartWorkGroupAccess(identity, input.projectId, this.roles);
    if (denied !== null) return Promise.resolve(denied);
    const normalizedQueue = normalizeStartIssueQueue(input.issueNumber, input.issueQueue);
    if (!normalizedQueue.ok) return Promise.resolve({ ok: false, code: "INVALID_INPUT", field: "issueQueue", message: normalizedQueue.message });
    return this.wrapCall(async () => {
      if (input.leadTerminalId === undefined) return startWorkGroupWithDirectLead(this.launchDeps(), input, normalizedQueue.issueQueue);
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
    return {
      ...this.opContext(), ...(this.opts.authService !== undefined ? { authService: this.opts.authService } : {}),
      cleanupTracker: this.cleanupTracker, activePendingSlotHolders: this.activePendingSlotHolders,
      activeSpawningAgentIds: this.activeSpawningAgentIds, callerIdentity: identity,
      roles: this.roles, aiPrograms: this.aiPrograms, workflow: this.workflow, accountBindings: this.accountBindings,
      projectOverrides: this.projectOverrides, projectMergeMethodOrigins: this.projectMergeMethodOrigins,
      localCoreId: this.effectiveLocalCoreId(), geminiPreflight: this.geminiPreflight, accountRuntime: this.accountRuntime,
      listRosters: async () => (await listWorkGroupsFromDocs(this.opContext())).workGroups,
      ...(this.opts.quoteSync !== undefined ? { quoteSync: this.opts.quoteSync } : {}),
      getApiBaseUrl: this.opts.getApiBaseUrl ?? (() => ""),
      ...(this.opts.getRemoteApiBaseUrl !== undefined ? { getRemoteApiBaseUrl: this.opts.getRemoteApiBaseUrl } : {}),
      ...(this.opts.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: this.opts.allowInsecureRemoteSpawnUrl } : {}),
      logger: this.opts.logger,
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

  startSideTask(identity: Identity, input: StartSideTaskInput): Promise<WorkGroupResult<StartSideTaskOutput>> {
    return this.wrapCall(() => startSideTaskOp({ herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService, store: this.opts.store, callerIdentity: identity, roles: this.roles, aiPrograms: this.aiPrograms, accountBindings: this.accountBindings, localCoreId: this.effectiveLocalCoreId(), stateDir: this.opts.stateDir, nowIso: this.now().toISOString(), logger: this.opts.logger }, input));
  }

  disbandWorkGroup(identity: Identity, input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>> {
    const groupDenied = checkGroupAccess(identity, input.groupId, "workGroups.disband");
    if (groupDenied !== null) return Promise.resolve(groupDenied);
    return this.wrapCall(async () => {
      const denied = (await this.checkSpawnerPermission(identity, input.groupId, checkDisbandWorkGroupAccess)) ?? (await checkAsksBeforeDisband(this.opts, input.groupId, await this.freshMachineLookup()));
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
    return {
      ctx: this.opContext(), herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch,
      waitListeners: this.waitListeners, notifyWaiters: (gid: WorkGroupDocGroupId) => { this.notifyWaiters(gid); },
      onQueueAdvanced: (gid: WorkGroupDocGroupId, completedIssue: number) => { scheduleWorkGroupBoardContextRefresh(this.reconcileDeps()); return this.reapIssueSafe(gid, completedIssue); },
    };
  }

  reportWorkGroup(identity: Identity, input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.report");
    return denied !== null ? Promise.resolve(denied) : this.wrapCall(() => runReportWorkGroupOp(this.reportWaitDeps(), input));
  }
  withdrawRefusedReport(identity: Identity, rawInput: unknown): Promise<WorkGroupResult<undefined>> { return this.wrapCall(() => runWithdrawRefusedReportOp(this.reportWaitDeps(), identity, rawInput)); }
  setWorkGroupQueue(identity: Identity, input: SetWorkGroupQueueInput): Promise<WorkGroupResult<SetWorkGroupQueueOutput>> {
    const groupDenied = checkGroupAccess(identity, input.groupId, "workGroups.setQueue");
    if (groupDenied !== null) return Promise.resolve(groupDenied);
    return this.wrapCall(async () => (await this.checkSpawnerPermission(identity, input.groupId, checkSetWorkGroupQueueAccess)) ?? setWorkGroupQueueInDocs(this.opContext(), input).finally(() => { scheduleWorkGroupBoardContextRefresh(this.reconcileDeps()); }));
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
    return this.wrapCall(async () => {
      const denied = await this.checkSlotHolder(identity, input.holder, "slots.acquire");
      return denied ?? { ok: true, output: await acquireSlotInDoc(this.slotDeps(), input, await this.freshMachineLookup()) };
    });
  }

  releaseSlot(identity: Identity, input: ReleaseSlotInput): Promise<WorkGroupResult<ReleaseSlotOutput>> {
    if (input.force === true) {
      const denied = checkForceReleaseAccess(identity, this.roles);
      if (denied !== null) return Promise.resolve(denied);
    }
    return this.wrapCall(async () => {
      const denied = await this.checkSlotHolder(identity, input.holder, "slots.release");
      if (denied !== null) return denied;
      const outcome = await releaseSlotInDoc(this.slotDeps(), input, await this.freshMachineLookup());
      return outcome.ok ? { ok: true, output: outcome.output } : { ok: false, code: "INVALID_INPUT", field: "force" };
    });
  }

  listSlots(identity: Identity): Promise<WorkGroupResult<ListSlotsOutput>> {
    if (identity.kind === "standalone_agent") return Promise.resolve(forbiddenError(identity, "slots.list"));
    return this.wrapCall(async () => ({ ok: true, output: await listSlotsFromDoc(this.opts.herdrClient, await this.freshMachineLookup()) }));
  }

  removeMachineQuoteSnapshot(machine: string): Promise<QuoteSyncOutcome> { return removeMachineQuoteSnapshotWithLog(this.opts.quoteSync, this.opts.logger, machine); }

  private isClosed(): boolean { return this.closed; }
  private releaseReservationOnTerminalEnd(event: HerdrFactEvent): void {
    if ((event.type === "finished" || event.type === "removed") && event.terminal !== null) this.accountRuntime.registry.releaseAddress(event.terminal);
  }
  async handleHerdrSnapshot(snapshot: HerdrSnapshotPayload): Promise<void> {
    if (this.isClosed()) return;
    if (snapshot.localCore !== undefined) this.localCoreId = snapshot.localCore.id;
    await reconcileWorkGroupSnapshot(this.reconcileDeps(), snapshot);
    if (!this.isClosed()) { await this.mergeWatcher.recoverFromDoc(); this.supervisor.triggerEventPatrol(); }
  }
  async handleHerdrFactEvent(event: HerdrFactEvent): Promise<void> {
    if (this.isClosed()) return;
    this.releaseReservationOnTerminalEnd(event);
    await reconcileWorkGroupFactEvent(this.reconcileDeps(), event);
    if (!this.isClosed() && (event.type === "status" || event.type === "finished" || event.type === "removed" || event.type === "labels")) this.supervisor.triggerEventPatrol();
  }
  close(): void {
    this.closed = true; this.closing.abort(); this.mergeWatcher.close(); this.supervisor.close(); this.opts.quoteSync?.close();
    for (const set of this.waitListeners.values()) for (const fn of [...set]) fn(); this.waitListeners.clear();
  }
}

export function createWorkGroupService(options: WorkGroupServiceOptions): WorkGroupService { return new WorkGroupServiceImpl(options); }
