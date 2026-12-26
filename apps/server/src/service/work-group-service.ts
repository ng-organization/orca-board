import {
  LOCAL_MACHINE_CODE, ORCHESTRATION_MERGE_DEFAULTS, type AcquireSlotInput, type AcquireSlotOutput, type AgentId,
  type CheckWorkGroupDeviceInput, type CheckWorkGroupDeviceOutput, type DisbandWorkGroupInput, type DisbandWorkGroupOutput,
  type DispatchWorkGroupsInput, type DispatchWorkGroupsOutput, type GetWorkGroupInput, type GetWorkGroupOutput, type Identity,
  type ListSlotsOutput, type ListWorkGroupsOutput, type MergeWorkGroupInput, type MergeWorkGroupOutput, type OrchestrationMergeConfig,
  type ProjectOverridesTable, type ReleaseSlotInput, type ReleaseSlotOutput, type ReportDispatchInput, type ReportDispatchOutput,
  type ReportWorkGroupInput, type ReportWorkGroupOutput, type RoleEntry, type SetWorkGroupQueueInput, type SetWorkGroupQueueOutput,
  type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type StartSideTaskInput, type StartSideTaskOutput, type StartWorkGroupInput, type StartWorkGroupOutput,
  type WaitAllWorkGroupsInput, type WaitAllWorkGroupsOutput, type WaitWorkGroupInput, type WaitWorkGroupOutput,
  type WorkGroupDocGroupId, type WorkGroupMergeTaskRecord,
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
import { stripOwnerOnlyInboxFields } from "./work-group-answer-store.ts";
import { connectInboxPush } from "./work-group-inbox-changes.ts";
import { runMergeWorkGroupOp } from "./work-group-merge.ts";
import { WorkGroupMergeWatcher, type WorkGroupMergeWatcherDeps } from "./work-group-merge-watcher.ts";
import type { MergeMethodOverrideOrigin } from "./work-group-node-checks.ts";
import type { QuoteSyncOutcome } from "./work-group-quote-sync-remote.ts";
import { normalizeStartIssueQueue, setWorkGroupQueueInDocs } from "./work-group-queue.ts";
import { reconcileWorkGroupFactEvent, reconcileWorkGroupSnapshot, scheduleWorkGroupBoardContextRefresh } from "./work-group-reconcile.ts";
import { runReportWorkGroupOp, runWaitWorkGroupOp, runWithdrawRefusedReportOp } from "./work-group-report-ops.ts";
import { disbandWorkGroupInDocs, getWorkGroupFromDocs, listWorkGroupsFromDocs, startWorkGroupInDocs, type RosterOpContext } from "./work-group-roster-ops.ts";
import { startSideTaskOp } from "./work-group-side.ts";
import { releaseSlotInDoc } from "./work-group-slot-release.ts";
import { acquireSlotInDoc, listSlotsFromDoc } from "./work-group-slots.ts";
import { spawnWorkGroupRole } from "./work-group-spawn.ts";
import { checkWorkGroupDeviceImpl } from "./work-group-spawn-checks.ts";
import { probeGeminiAppLoggedIn } from "./work-group-spawn-wiring.ts";
import { WorkGroupSupervisor } from "./work-group-supervisor.ts";
import { reapIssueSafe, tablesSource, wrapCall } from "./work-group-service-orchestration.ts";
import type { LiveOrchestrationTables } from "./orchestration-config-holder.ts";
import type { WorkGroupService, WorkGroupServiceOptions } from "./work-group-service-types.ts";
import { buildMachineLookupFromViews, loadFreshMachineLookup, resolveTerminalRef } from "./work-group-terminal-address.ts";

export type { WorkGroupResult, WorkGroupService, WorkGroupServiceError, WorkGroupServiceOptions };

class WorkGroupServiceImpl implements WorkGroupService {
  private readonly opts: WorkGroupServiceOptions; private readonly tables: () => LiveOrchestrationTables;
  private readonly mergeConfig: OrchestrationMergeConfig;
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
    this.opts = options; connectInboxPush(options, this.closing.signal); this.tables = tablesSource(options);
    this.mergeConfig = options.mergeConfig ?? { ...ORCHESTRATION_MERGE_DEFAULTS };
    this.projectOverrides = options.projectOverrides ?? []; this.projectMergeMethodOrigins = options.projectMergeMethodOrigins ?? {};
    this.githubMergeAdapter = options.githubMergeAdapter ?? createGithubMergeAdapter(); this.now = options.now ?? (() => new Date());
    const authOpt = options.authService !== undefined ? { authService: options.authService } : {};
    this.accountRuntime = createAccountSelectionRuntime({ herdrClient: options.herdrClient, quotaService: options.quotaService, limits: options.supervisorLimits, logger: options.logger, now: () => this.now().getTime() });
    this.cleanupTracker = new WorkGroupCleanupTracker({ herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch, ...authOpt, logger: options.logger });
    this.geminiPreflight = createGeminiAppPreflightChecker({ client: options.herdrClient, dispatch: options.herdrDispatch, isGeminiLoggedIn: ({ machine }) => probeGeminiAppLoggedIn(options.herdrClient, machine) });
    const pollOpt = options.mergePollIntervalMs !== undefined ? { mergePollIntervalMs: options.mergePollIntervalMs } : {};
    this.mergeWatcherDeps = { herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch, boardService: options.boardService, store: options.store, githubMergeAdapter: this.githubMergeAdapter, mergeConfig: this.mergeConfig, ...pollOpt, logger: options.logger, now: this.now, onReportAdvanced: (gid) => { this.notifyWaiters(gid); }, onActiveMergesChanged: (tasks) => { options.boardService.updateActiveMergeTasks?.(tasks); }, onMergedIssue: (gid) => reapIssueSafe(this.opts, this.now, this.activeSpawningAgentIds, gid) };
    this.mergeWatcher = new WorkGroupMergeWatcher(this.mergeWatcherDeps); this.watchdog = createWatchdogService({ store: options.store, readPatrolStatus: () => this.supervisor.readStatus(), logger: options.logger, now: this.now });
    this.supervisor = new WorkGroupSupervisor({ activeSpawningAgentIds: this.activeSpawningAgentIds, ...(options.sessionLocator !== undefined ? { sessionLocator: options.sessionLocator } : {}), ...(options.desktopRegistryPath !== undefined ? { desktopRegistryPath: options.desktopRegistryPath } : {}), ...(options.projectResolver !== undefined ? { projectResolver: options.projectResolver } : {}), ...(options.knownCommands !== undefined ? { knownCommands: options.knownCommands } : {}), ...(options.notificationLedger !== undefined ? { notificationLedger: options.notificationLedger } : {}), herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch, boardService: options.boardService, store: options.store, roles: options.roles ?? [], aiPrograms: options.aiPrograms ?? [], accountBindings: options.accountBindings ?? [], getOrchestration: this.tables, ...(options.quotaService !== undefined ? { quotaService: options.quotaService } : {}), ...(options.quoteSync !== undefined ? { quoteSync: options.quoteSync } : {}), ...(options.authService !== undefined ? { authService: options.authService } : {}), ...(options.supervisorLimits !== undefined ? { limits: options.supervisorLimits } : {}), ...(options.mainAheadWatches !== undefined ? { mainAheadWatches: options.mainAheadWatches } : {}), getLocalCoreId: () => this.effectiveLocalCoreId(), accountRuntime: this.accountRuntime, cleanupTracker: this.cleanupTracker, ...(options.getApiBaseUrl !== undefined ? { getApiBaseUrl: options.getApiBaseUrl } : {}), ...(options.getRemoteApiBaseUrl !== undefined ? { getRemoteApiBaseUrl: options.getRemoteApiBaseUrl } : {}), ...(options.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: options.allowInsecureRemoteSpawnUrl } : {}), logger: options.logger, now: this.now });
  }

  private opContext(tables: LiveOrchestrationTables): RosterOpContext {
    return {
      herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService, store: this.opts.store,
      configVersion: tables.version, pinnedTables: { roles: [...tables.roles], aiPrograms: [...tables.aiPrograms], workflow: [...tables.workflow] },
      logger: this.opts.logger, nowIso: this.now().toISOString(), ...(this.opts.desktopRegistryPath !== undefined ? { desktopRegistryPath: this.opts.desktopRegistryPath } : {}),
    };
  }

  private slotDeps() { return { herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch }; }
  private freshMachineLookup(tables: LiveOrchestrationTables) { return loadFreshMachineLookup(this.opContext(tables)); }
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

  private launchDeps(tables: LiveOrchestrationTables) {
    const ctx = this.opContext(tables);
    return {
      ctx, herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch,
      boardService: this.opts.boardService, store: this.opts.store,
      ...(this.opts.authService !== undefined ? { authService: this.opts.authService } : {}),
      ...(this.opts.projectResolver !== undefined ? { projectResolver: this.opts.projectResolver } : {}),
      ...(this.opts.quoteSync !== undefined ? { quoteSync: this.opts.quoteSync } : {}),
      cleanupTracker: this.cleanupTracker, baseTerminalFlight: this.baseTerminalFlight,
      roles: tables.roles, aiPrograms: tables.aiPrograms, accountBindings: tables.accountBindings,
      localCoreId: this.effectiveLocalCoreId(), getApiBaseUrl: this.opts.getApiBaseUrl ?? (() => ""),
      ...(this.opts.getRemoteApiBaseUrl !== undefined ? { getRemoteApiBaseUrl: this.opts.getRemoteApiBaseUrl } : {}),
      ...(this.opts.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: this.opts.allowInsecureRemoteSpawnUrl } : {}),
      logger: this.opts.logger, nowIso: ctx.nowIso,
    };
  }

  startWorkGroup(identity: Identity, input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>> {
    const tables = this.tables();
    const denied = checkStartWorkGroupAccess(identity, input.projectId, tables.roles);
    if (denied !== null) return Promise.resolve(denied);
    const normalizedQueue = normalizeStartIssueQueue(input.issueNumber, input.issueQueue);
    if (!normalizedQueue.ok) return Promise.resolve({ ok: false, code: "INVALID_INPUT", field: "issueQueue", message: normalizedQueue.message });
    return wrapCall(this.opts.logger, async () => {
      if (input.leadTerminalId === undefined) return startWorkGroupWithDirectLead(this.launchDeps(tables), input, normalizedQueue.issueQueue);
      const ctx = this.opContext(tables);
      const listed = await this.opts.herdrClient.listTerminals(true);
      const machineCtx = buildMachineLookupFromViews({ ...ctx, machines: listed.machines });
      if (!isValidMasterLeadTerminal(input.leadTerminalId, listed.terminals, machineCtx)) return { ok: false, code: "INVALID_INPUT", field: "leadTerminalId" };
      const resolvedLead = resolveTerminalRef(input.leadTerminalId, machineCtx);
      const leadTerminalId = resolvedLead.terminalId.startsWith(`${LOCAL_MACHINE_CODE}:`)
        ? input.leadTerminalId
        : resolvedLead.terminalId;
      return { ok: true, output: await startWorkGroupInDocs(ctx, { projectId: input.projectId, issueNumber: input.issueNumber, leadTerminalId }, normalizedQueue.issueQueue) };
    });
  }

  dispatchWorkGroups(identity: Identity, input: DispatchWorkGroupsInput): Promise<WorkGroupResult<DispatchWorkGroupsOutput>> {
    const denied = checkDispatchWorkGroupsAccess(identity, input.projectId);
    return denied !== null ? Promise.resolve(denied) : wrapCall(this.opts.logger, () => dispatchWorkGroupsOp(this.launchDeps(this.tables()), input));
  }

  reportDispatch(identity: Identity, input: ReportDispatchInput): Promise<WorkGroupResult<ReportDispatchOutput>> {
    return wrapCall(this.opts.logger, () => runReportDispatchOp(this.launchDeps(this.tables()), identity, input));
  }

  listWorkGroups(identity: Identity): Promise<WorkGroupResult<ListWorkGroupsOutput>> {
    return wrapCall(this.opts.logger, async () => {
      if (identity.kind === "owner") return { ok: true, output: await listWorkGroupsFromDocs(this.opContext(this.tables())) };
      const docGroupId = extractCallerDocGroupId(identity);
      if (docGroupId === null) return { ok: true, output: { workGroups: [] } };
      const own = await getWorkGroupFromDocs(this.opContext(this.tables()), docGroupId);
      return { ok: true, output: { workGroups: own !== null ? [own.workGroup] : [] } };
    });
  }

  getWorkGroup(identity: Identity, input: GetWorkGroupInput): Promise<WorkGroupResult<GetWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.get");
    if (denied !== null) return Promise.resolve(denied);
    return wrapCall(this.opts.logger, async () => {
      const output = await getWorkGroupFromDocs(this.opContext(this.tables()), input.groupId);
      if (output === null) return { ok: false, code: "INVALID_INPUT", field: "groupId" };
      const inbox = identity.kind === "owner" ? output.inbox : output.inbox.map(stripOwnerOnlyInboxFields);
      return { ok: true, output: { ...output, inbox } };
    });
  }

  checkDevice(identity: Identity, input: CheckWorkGroupDeviceInput): Promise<WorkGroupResult<CheckWorkGroupDeviceOutput>> {
    const tables = this.tables();
    const denied = checkDeviceWorkGroupAccess(identity, tables.roles);
    return denied !== null ? Promise.resolve(denied) : wrapCall(this.opts.logger, () => checkWorkGroupDeviceImpl(this.opContext(tables), input));
  }

  private buildSpawnDeps(identity: Identity, tables: LiveOrchestrationTables) {
    return {
      ...this.opContext(tables), ...(this.opts.authService !== undefined ? { authService: this.opts.authService } : {}),
      ...(this.opts.projectResolver !== undefined ? { projectResolver: this.opts.projectResolver } : {}),
      cleanupTracker: this.cleanupTracker, activePendingSlotHolders: this.activePendingSlotHolders,
      activeSpawningAgentIds: this.activeSpawningAgentIds, callerIdentity: identity,
      roles: tables.roles, aiPrograms: tables.aiPrograms, workflow: tables.workflow, accountBindings: tables.accountBindings,
      projectOverrides: this.projectOverrides, projectMergeMethodOrigins: this.projectMergeMethodOrigins,
      localCoreId: this.effectiveLocalCoreId(), geminiPreflight: this.geminiPreflight, accountRuntime: this.accountRuntime,
      listRosters: async () => (await listWorkGroupsFromDocs(this.opContext(tables))).workGroups,
      ...(this.opts.quoteSync !== undefined ? { quoteSync: this.opts.quoteSync } : {}),
      getApiBaseUrl: this.opts.getApiBaseUrl ?? (() => ""),
      ...(this.opts.getRemoteApiBaseUrl !== undefined ? { getRemoteApiBaseUrl: this.opts.getRemoteApiBaseUrl } : {}),
      ...(this.opts.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: this.opts.allowInsecureRemoteSpawnUrl } : {}),
      logger: this.opts.logger,
    };
  }

  spawnWorkGroup(identity: Identity, input: SpawnWorkGroupInput): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.spawn");
    return denied !== null ? Promise.resolve(denied) : wrapCall(this.opts.logger, () => spawnWorkGroupRole(this.buildSpawnDeps(identity, this.tables()), input));
  }

  private async checkSpawnerPermission(
    identity: Identity, groupId: WorkGroupDocGroupId, tables: LiveOrchestrationTables,
    check: (id: Identity, gid: WorkGroupDocGroupId, roles: readonly RoleEntry[]) => WorkGroupServiceError | null,
  ): Promise<WorkGroupServiceError | null> {
    if (identity.kind === "owner") return null;
    return check(identity, groupId, await readEffectiveGroupRoles(this.opts.herdrClient, groupId, tables.roles));
  }

  startSideTask(identity: Identity, input: StartSideTaskInput): Promise<WorkGroupResult<StartSideTaskOutput>> {
    const tables = this.tables();
    return wrapCall(this.opts.logger, () => startSideTaskOp({ herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService, store: this.opts.store, callerIdentity: identity, roles: tables.roles, aiPrograms: tables.aiPrograms, accountBindings: tables.accountBindings, localCoreId: this.effectiveLocalCoreId(), stateDir: this.opts.stateDir, nowIso: this.now().toISOString(), logger: this.opts.logger }, input));
  }

  disbandWorkGroup(identity: Identity, input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>> {
    const groupDenied = checkGroupAccess(identity, input.groupId, "workGroups.disband");
    if (groupDenied !== null) return Promise.resolve(groupDenied);
    return wrapCall(this.opts.logger, async () => {
      const tables = this.tables();
      const denied = (await this.checkSpawnerPermission(identity, input.groupId, tables, checkDisbandWorkGroupAccess)) ?? (await checkAsksBeforeDisband(this.opts, input.groupId, await this.freshMachineLookup(tables)));
      if (denied !== null) return denied;
      const onCleanupGroup = (refs: readonly string[], ctx: Parameters<WorkGroupCleanupTracker["cleanupGroup"]>[2], members: Parameters<WorkGroupCleanupTracker["cleanupGroup"]>[3]) =>
        this.cleanupTracker.cleanupGroup(input.groupId, refs, ctx, members);
      await this.mergeWatcher.cleanupGroup(input.groupId);
      return { ok: true, output: await disbandWorkGroupInDocs(this.opContext(tables), { groupId: input.groupId, force: input.force, onCleanupGroup }) };
    });
  }

  mergeWorkGroup(identity: Identity, input: MergeWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<MergeWorkGroupOutput>> {
    const groupDenied = checkGroupAccess(identity, input.groupId, "workGroups.merge");
    if (groupDenied !== null) return Promise.resolve(groupDenied);
    return wrapCall(this.opts.logger, async () => {
      const denied = await this.checkSpawnerPermission(identity, input.groupId, this.tables(), checkMergeWorkGroupAccess);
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
      ctx: this.opContext(this.tables()), herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch,
      waitListeners: this.waitListeners, notifyWaiters: (gid: WorkGroupDocGroupId) => { this.notifyWaiters(gid); },
      onQueueAdvanced: (gid: WorkGroupDocGroupId, completedIssue: number) => { scheduleWorkGroupBoardContextRefresh(this.reconcileDeps()); return reapIssueSafe(this.opts, this.now, this.activeSpawningAgentIds, gid, completedIssue); },
    };
  }

  reportWorkGroup(identity: Identity, input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.report");
    return denied !== null ? Promise.resolve(denied) : wrapCall(this.opts.logger, () => runReportWorkGroupOp(this.reportWaitDeps(), input));
  }
  withdrawRefusedReport(identity: Identity, rawInput: unknown): Promise<WorkGroupResult<undefined>> { return wrapCall(this.opts.logger, () => runWithdrawRefusedReportOp(this.reportWaitDeps(), identity, rawInput)); }
  setWorkGroupQueue(identity: Identity, input: SetWorkGroupQueueInput): Promise<WorkGroupResult<SetWorkGroupQueueOutput>> {
    const groupDenied = checkGroupAccess(identity, input.groupId, "workGroups.setQueue");
    if (groupDenied !== null) return Promise.resolve(groupDenied);
    const tables = this.tables();
    return wrapCall(this.opts.logger, async () => (await this.checkSpawnerPermission(identity, input.groupId, tables, checkSetWorkGroupQueueAccess)) ?? setWorkGroupQueueInDocs(this.opContext(tables), input).finally(() => { scheduleWorkGroupBoardContextRefresh(this.reconcileDeps()); }));
  }
  waitWorkGroup(identity: Identity, input: WaitWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.wait");
    return denied !== null ? Promise.resolve(denied) : wrapCall(this.opts.logger, () => runWaitWorkGroupOp(this.reportWaitDeps(), input, signal));
  }

  waitAllWorkGroups(identity: Identity, input: WaitAllWorkGroupsInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitAllWorkGroupsOutput>> {
    const denied = checkWaitAllWorkGroupsAccess(identity, this.tables().roles);
    if (denied !== null) return Promise.resolve(denied);
    return wrapCall(this.opts.logger, async () => ({ ok: true, output: await this.supervisor.waitAll({ timeoutSeconds: input.timeoutSeconds, includeMainAhead: input.includeMainAhead, requestedGroupIds: input.groupIds, resolvePermittedGroupIds: (rosters) => resolvePermittedWaitAllGroupIds(identity, rosters) }, signal) }));
  }
  private async checkSlotHolder(identity: Identity, holder: string, procedure: string, tables: LiveOrchestrationTables): Promise<WorkGroupServiceError | null> {
    if (identity.kind !== "role") return null;
    return (await isCallerGroupHolder({ ...this.opContext(tables), identity, holder })) ? null : forbiddenError(identity, procedure);
  }

  acquireSlot(identity: Identity, input: AcquireSlotInput): Promise<WorkGroupResult<AcquireSlotOutput>> {
    if (identity.kind === "standalone_agent") return Promise.resolve(forbiddenError(identity, "slots.acquire"));
    return wrapCall(this.opts.logger, async () => {
      const tables = this.tables();
      const denied = await this.checkSlotHolder(identity, input.holder, "slots.acquire", tables);
      return denied ?? { ok: true, output: await acquireSlotInDoc(this.slotDeps(), input, await this.freshMachineLookup(tables)) };
    });
  }

  releaseSlot(identity: Identity, input: ReleaseSlotInput): Promise<WorkGroupResult<ReleaseSlotOutput>> {
    const tables = this.tables();
    if (input.force === true) {
      const denied = checkForceReleaseAccess(identity, tables.roles);
      if (denied !== null) return Promise.resolve(denied);
    }
    return wrapCall(this.opts.logger, async () => {
      const denied = await this.checkSlotHolder(identity, input.holder, "slots.release", tables);
      if (denied !== null) return denied;
      return releaseSlotInDoc(this.slotDeps(), input, await this.freshMachineLookup(tables));
    });
  }

  listSlots(identity: Identity): Promise<WorkGroupResult<ListSlotsOutput>> {
    if (identity.kind === "standalone_agent") return Promise.resolve(forbiddenError(identity, "slots.list"));
    return wrapCall(this.opts.logger, async () => ({ ok: true, output: await listSlotsFromDoc(this.opts.herdrClient, await this.freshMachineLookup(this.tables())) }));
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
  recordSessionEnd(terminalId: string, reason: Parameters<WorkGroupSupervisor["recordSessionEnd"]>[1]): void {
    this.supervisor.recordSessionEnd(terminalId, reason);
  }
  getSessionEndReason(terminalId: string): ReturnType<WorkGroupSupervisor["getSessionEndReason"]> {
    return this.supervisor.getSessionEndReason(terminalId);
  }
  shouldSuppressHelperDialogPush(terminalId: string, waitingKind: string | null): boolean {
    return this.supervisor.shouldSuppressHelperDialogPush(terminalId, waitingKind);
  }
  setOwnerPush(push: Parameters<WorkGroupSupervisor["setOwnerPush"]>[0]): void {
    this.supervisor.setOwnerPush(push);
  }
  close(): void {
    this.closed = true; this.closing.abort(); this.mergeWatcher.close(); this.supervisor.close(); this.opts.quoteSync?.close();
    for (const set of this.waitListeners.values()) for (const fn of [...set]) fn(); this.waitListeners.clear();
  }
}

export function createWorkGroupService(options: WorkGroupServiceOptions): WorkGroupService { return new WorkGroupServiceImpl(options); }
