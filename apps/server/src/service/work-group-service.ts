import {
  type AccountBindingEntry, type AcquireSlotInput, type AcquireSlotOutput, type AgentId, type AiProgramEntry,
  type CheckWorkGroupDeviceInput, type CheckWorkGroupDeviceOutput, type DisbandWorkGroupInput, type DisbandWorkGroupOutput,
  type GetWorkGroupInput, type GetWorkGroupOutput, type Identity, type ListSlotsOutput, type ListWorkGroupsOutput,
  type ReleaseSlotInput, type ReleaseSlotOutput, type ReportWorkGroupInput, type ReportWorkGroupOutput, type RoleEntry,
  type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type StartWorkGroupInput, type StartWorkGroupOutput,
  type WaitWorkGroupInput, type WaitWorkGroupOutput, type WorkGroupDocGroupId, type WorkflowNode,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrFactEvent, HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import {
  checkDeviceWorkGroupAccess, checkDisbandWorkGroupAccess, checkForceReleaseAccess, checkGroupAccess,
  checkStartWorkGroupAccess, extractCallerDocGroupId, forbiddenError, isCallerGroupHolder,
  isValidMasterLeadTerminal, readEffectiveGroupRoles, type WorkGroupResult, type WorkGroupServiceError,
} from "./work-group-access.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { createGeminiAppPreflightChecker, type GeminiAppPreflightChecker } from "./work-group-gemini-preflight.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import type { QuoteSyncOutcome } from "./work-group-quote-sync-remote.ts";
import { reconcileWorkGroupFactEvent, reconcileWorkGroupSnapshot } from "./work-group-reconcile.ts";
import { runReportWorkGroupOp, runWaitWorkGroupOp } from "./work-group-report-ops.ts";
import {
  disbandWorkGroupInDocs, getWorkGroupFromDocs, listWorkGroupsFromDocs, startWorkGroupInDocs, type RosterOpContext,
} from "./work-group-roster-ops.ts";
import { acquireSlotInDoc, listSlotsFromDoc, releaseSlotInDoc } from "./work-group-slots.ts";
import { spawnWorkGroupRole } from "./work-group-spawn.ts";
import { checkWorkGroupDeviceImpl } from "./work-group-spawn-checks.ts";
import { probeGeminiAppLoggedIn } from "./work-group-spawn-wiring.ts";
import { buildMachineLookupFromViews, loadFreshMachineLookup } from "./work-group-terminal-address.ts";

export type { WorkGroupResult, WorkGroupServiceError };

export interface WorkGroupServiceOptions {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly configVersion: string;
  readonly roles?: readonly RoleEntry[];
  readonly aiPrograms?: readonly AiProgramEntry[];
  readonly workflow?: readonly WorkflowNode[];
  readonly accountBindings?: readonly AccountBindingEntry[];
  readonly quoteSync?: WorkGroupQuoteSync;
  readonly authService?: AuthService;
  readonly getApiBaseUrl?: () => string;
  readonly getRemoteApiBaseUrl?: () => string | null;
  readonly allowInsecureRemoteSpawnUrl?: boolean;
  readonly logger: ServerLogger;
  readonly now?: () => Date;
}

export interface WorkGroupService {
  startWorkGroup(identity: Identity, input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>>;
  listWorkGroups(identity: Identity): Promise<WorkGroupResult<ListWorkGroupsOutput>>;
  getWorkGroup(identity: Identity, input: GetWorkGroupInput): Promise<WorkGroupResult<GetWorkGroupOutput>>;
  checkDevice(identity: Identity, input: CheckWorkGroupDeviceInput): Promise<WorkGroupResult<CheckWorkGroupDeviceOutput>>;
  spawnWorkGroup(identity: Identity, input: SpawnWorkGroupInput): Promise<WorkGroupResult<SpawnWorkGroupOutput>>;
  reportWorkGroup(identity: Identity, input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>>;
  waitWorkGroup(identity: Identity, input: WaitWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitWorkGroupOutput>>;
  disbandWorkGroup(identity: Identity, input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>>;
  acquireSlot(identity: Identity, input: AcquireSlotInput): Promise<WorkGroupResult<AcquireSlotOutput>>;
  releaseSlot(identity: Identity, input: ReleaseSlotInput): Promise<WorkGroupResult<ReleaseSlotOutput>>;
  listSlots(identity: Identity): Promise<WorkGroupResult<ListSlotsOutput>>;
  removeMachineQuoteSnapshot(machine: string): Promise<QuoteSyncOutcome>;
  handleHerdrSnapshot(snapshot: HerdrSnapshotPayload): Promise<void>;
  handleHerdrFactEvent(event: HerdrFactEvent): Promise<void>;
  close(): void;
}

class WorkGroupServiceImpl implements WorkGroupService {
  private readonly opts: WorkGroupServiceOptions;
  private readonly roles: readonly RoleEntry[];
  private readonly aiPrograms: readonly AiProgramEntry[];
  private readonly workflow: readonly WorkflowNode[];
  private readonly accountBindings: readonly AccountBindingEntry[];
  private readonly cleanupTracker: WorkGroupCleanupTracker;
  private readonly geminiPreflight: GeminiAppPreflightChecker;
  private readonly now: () => Date;
  private readonly waitListeners = new Map<WorkGroupDocGroupId, Set<() => void>>();
  private readonly activePendingSlotHolders = new Set<string>();
  private readonly activeSpawningAgentIds = new Set<AgentId>();
  private localCoreId: string | null = null;

  constructor(options: WorkGroupServiceOptions) {
    this.opts = options;
    this.roles = options.roles ?? [];
    this.aiPrograms = options.aiPrograms ?? [];
    this.workflow = options.workflow ?? [];
    this.accountBindings = options.accountBindings ?? [];
    this.now = options.now ?? (() => new Date());
    this.cleanupTracker = new WorkGroupCleanupTracker({
      herdrClient: options.herdrClient, herdrDispatch: options.herdrDispatch,
      ...(options.authService !== undefined ? { authService: options.authService } : {}), logger: options.logger,
    });
    this.geminiPreflight = createGeminiAppPreflightChecker({
      client: options.herdrClient, dispatch: options.herdrDispatch,
      isGeminiLoggedIn: ({ machine }) => probeGeminiAppLoggedIn(options.herdrClient, machine),
    });
  }

  private opContext(): RosterOpContext {
    return {
      herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService,
      store: this.opts.store, configVersion: this.opts.configVersion,
      pinnedTables: { roles: [...this.roles], aiPrograms: [...this.aiPrograms], workflow: [...this.workflow] },
      nowIso: this.now().toISOString(),
    };
  }

  private slotDeps() { return { herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch }; }
  private freshMachineLookup() { return loadFreshMachineLookup(this.opContext()); }
  private effectiveLocalCoreId(): string | null { return this.localCoreId ?? this.opts.boardService.getLocalCoreId?.() ?? null; }

  private reconcileDeps() {
    return {
      herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch, boardService: this.opts.boardService,
      store: this.opts.store, ...(this.opts.authService !== undefined ? { authService: this.opts.authService } : {}),
      cleanupTracker: this.cleanupTracker, activePendingSlotHolders: this.activePendingSlotHolders,
      activeSpawningAgentIds: this.activeSpawningAgentIds, logger: this.opts.logger, now: this.now,
      onReportAdvanced: (gid: WorkGroupDocGroupId) => { this.notifyWaiters(gid); },
    };
  }

  private notifyWaiters(groupId: WorkGroupDocGroupId): void {
    const listeners = this.waitListeners.get(groupId);
    if (listeners !== undefined) for (const fn of [...listeners]) fn();
  }

  private async wrapCall<T>(fn: () => Promise<WorkGroupResult<T>>): Promise<WorkGroupResult<T>> {
    try {
      return await fn();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.opts.logger.warn("work_group_service_error", { error: message });
      return { ok: false, code: "BACKEND_UNAVAILABLE", message };
    }
  }

  startWorkGroup(identity: Identity, input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>> {
    const denied = checkStartWorkGroupAccess(identity, input.projectId, this.roles);
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(async () => {
      const ctx = this.opContext();
      const listed = await this.opts.herdrClient.listTerminals(true);
      const machineCtx = buildMachineLookupFromViews({ ...ctx, machines: listed.machines });
      if (!isValidMasterLeadTerminal(input.leadTerminalId, listed.terminals, machineCtx)) {
        return { ok: false, code: "INVALID_INPUT", field: "leadTerminalId" };
      }
      return { ok: true, output: await startWorkGroupInDocs(ctx, input) };
    });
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

  spawnWorkGroup(identity: Identity, input: SpawnWorkGroupInput): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.spawn");
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(() =>
      spawnWorkGroupRole(
        {
          ...this.opContext(), ...(this.opts.authService !== undefined ? { authService: this.opts.authService } : {}),
          cleanupTracker: this.cleanupTracker, activePendingSlotHolders: this.activePendingSlotHolders,
          activeSpawningAgentIds: this.activeSpawningAgentIds, callerIdentity: identity,
          roles: this.roles, aiPrograms: this.aiPrograms, workflow: this.workflow,
          accountBindings: this.accountBindings, localCoreId: this.effectiveLocalCoreId(), geminiPreflight: this.geminiPreflight,
          ...(this.opts.quoteSync !== undefined ? { quoteSync: this.opts.quoteSync } : {}),
          getApiBaseUrl: this.opts.getApiBaseUrl ?? (() => ""),
          ...(this.opts.getRemoteApiBaseUrl !== undefined ? { getRemoteApiBaseUrl: this.opts.getRemoteApiBaseUrl } : {}),
          ...(this.opts.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: this.opts.allowInsecureRemoteSpawnUrl } : {}),
          logger: this.opts.logger,
        },
        input,
      ),
    );
  }

  disbandWorkGroup(identity: Identity, input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>> {
    const groupDenied = checkGroupAccess(identity, input.groupId, "workGroups.disband");
    if (groupDenied !== null) return Promise.resolve(groupDenied);
    return this.wrapCall(async () => {
      if (identity.kind !== "owner") {
        const denied = checkDisbandWorkGroupAccess(identity, input.groupId, await readEffectiveGroupRoles(this.opts.herdrClient, input.groupId, this.roles));
        if (denied !== null) return denied;
      }
      const onCleanupGroup = (refs: readonly string[], ctx: Parameters<WorkGroupCleanupTracker["cleanupGroup"]>[2], members: Parameters<WorkGroupCleanupTracker["cleanupGroup"]>[3]) =>
        this.cleanupTracker.cleanupGroup(input.groupId, refs, ctx, members);
      return { ok: true, output: await disbandWorkGroupInDocs(this.opContext(), { groupId: input.groupId, force: input.force, onCleanupGroup }) };
    });
  }

  private reportWaitDeps() {
    return {
      ctx: this.opContext(), herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch,
      waitListeners: this.waitListeners, notifyWaiters: (gid: WorkGroupDocGroupId) => { this.notifyWaiters(gid); },
    };
  }

  reportWorkGroup(identity: Identity, input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.report");
    return denied !== null ? Promise.resolve(denied) : this.wrapCall(() => runReportWorkGroupOp(this.reportWaitDeps(), input));
  }

  waitWorkGroup(identity: Identity, input: WaitWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.wait");
    return denied !== null ? Promise.resolve(denied) : this.wrapCall(() => runWaitWorkGroupOp(this.reportWaitDeps(), input, signal));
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

  async removeMachineQuoteSnapshot(machine: string): Promise<QuoteSyncOutcome> {
    if (this.opts.quoteSync === undefined) {
      const reason = "Quote snapshot sync service is unavailable";
      this.opts.logger.warn("work_group_quote_snapshot_remove_failed", { machine, reason });
      return { ok: false, reason };
    }
    try {
      const outcome = await this.opts.quoteSync.removeMachineQuoteSnapshot(machine);
      if (!outcome.ok) {
        this.opts.logger.warn("work_group_quote_snapshot_remove_failed", { machine, reason: outcome.reason });
      }
      return outcome;
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      this.opts.logger.warn("work_group_quote_snapshot_remove_failed", { machine, reason });
      return { ok: false, reason };
    }
  }

  handleHerdrSnapshot(snapshot: HerdrSnapshotPayload): Promise<void> {
    if (snapshot.localCore !== undefined) this.localCoreId = snapshot.localCore.id;
    return reconcileWorkGroupSnapshot(this.reconcileDeps(), snapshot);
  }

  handleHerdrFactEvent(event: HerdrFactEvent): Promise<void> {
    return reconcileWorkGroupFactEvent(this.reconcileDeps(), event);
  }

  close(): void {
    this.opts.quoteSync?.close();
    for (const set of this.waitListeners.values()) for (const fn of [...set]) fn();
    this.waitListeners.clear();
  }
}

export function createWorkGroupService(options: WorkGroupServiceOptions): WorkGroupService {
  return new WorkGroupServiceImpl(options);
}
