import {
  API_PREFIX, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type AcquireSlotInput, type AcquireSlotOutput, type AiProgramEntry,
  type CheckWorkGroupDeviceInput, type CheckWorkGroupDeviceOutput,
  type DisbandWorkGroupInput, type DisbandWorkGroupOutput, type GetWorkGroupInput, type GetWorkGroupOutput,
  type Identity, type ListSlotsOutput, type ListWorkGroupsOutput, type ReleaseSlotInput, type ReleaseSlotOutput,
  type ReportWorkGroupInput, type ReportWorkGroupOutput, type RoleEntry,
  type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type StartWorkGroupInput, type StartWorkGroupOutput,
  type WaitWorkGroupInput, type WaitWorkGroupOutput, type WorkGroupDocGroupId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrFactEvent, HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import {
  checkDeviceWorkGroupAccess, checkDisbandWorkGroupAccess, checkForceReleaseAccess,
  checkGroupAccess, checkSpawnWorkGroupAccess, checkStartWorkGroupAccess,
  extractCallerDocGroupId, forbiddenError, isCallerGroupHolder, isReportFromGroupMember, isValidMasterLeadTerminal,
  type WorkGroupResult, type WorkGroupServiceError,
} from "./work-group-access.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { DocBackendUnavailableError, readDocOrNull } from "./work-group-doc-cas.ts";
import { deliverWorkGroupReport, findMemberRoleFromTerminals, summarizeReportPayload } from "./work-group-inbox.ts";
import { extractLabelsFromFactEvent, reconcileSingleTerminalReport } from "./work-group-report-labels.ts";
import { disbandWorkGroupInDocs, getWorkGroupFromDocs, listWorkGroupsFromDocs, startWorkGroupInDocs, type RosterOpContext } from "./work-group-roster-ops.ts";
import { acquireSlotInDoc, listSlotsFromDoc, reconcileSlotsInDoc, releaseSlotInDoc } from "./work-group-slots.ts";
import { spawnWorkGroupRole } from "./work-group-spawn.ts";
import { checkWorkGroupDeviceImpl } from "./work-group-spawn-checks.ts";
import { buildMachineLookupFromViews, buildStrictMachineLookupFromViews, loadFreshMachineLookup, resolveTerminalRef } from "./work-group-terminal-address.ts";

export type { WorkGroupResult, WorkGroupServiceError };

const FALLBACK_API_BASE_URL = `http://127.0.0.1${API_PREFIX}`;

export interface WorkGroupServiceOptions {
  readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService; readonly store: StoragePort;
  readonly configVersion: string; readonly roles?: readonly RoleEntry[];
  readonly aiPrograms?: readonly AiProgramEntry[]; readonly authService?: AuthService;
  readonly getApiBaseUrl?: () => string; readonly logger: ServerLogger; readonly now?: () => Date;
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
  handleHerdrSnapshot(snapshot: HerdrSnapshotPayload): Promise<void>;
  handleHerdrFactEvent(event: HerdrFactEvent): Promise<void>;
  close(): void;
}

class WorkGroupServiceImpl implements WorkGroupService {
  private readonly opts: WorkGroupServiceOptions;
  private readonly roles: readonly RoleEntry[];
  private readonly aiPrograms: readonly AiProgramEntry[];
  private readonly cleanupTracker: WorkGroupCleanupTracker;
  private readonly now: () => Date;
  private readonly waitListeners = new Map<WorkGroupDocGroupId, Set<() => void>>();

  constructor(options: WorkGroupServiceOptions) {
    this.opts = options;
    this.roles = options.roles ?? [];
    this.aiPrograms = options.aiPrograms ?? [];
    this.now = options.now ?? (() => new Date());
    this.cleanupTracker = new WorkGroupCleanupTracker({
      herdrClient: options.herdrClient,
      ...(options.authService !== undefined ? { authService: options.authService } : {}),
      logger: options.logger,
    });
  }

  private opContext(): RosterOpContext {
    return {
      herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch,
      boardService: this.opts.boardService, store: this.opts.store,
      configVersion: this.opts.configVersion, nowIso: this.now().toISOString(),
    };
  }

  private slotDeps() { return { herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch }; }
  private freshMachineLookup() { return loadFreshMachineLookup(this.opContext()); }

  private notifyWaiters(groupId: WorkGroupDocGroupId): void {
    const listeners = this.waitListeners.get(groupId);
    if (listeners !== undefined) for (const fn of [...listeners]) fn();
  }

  private async wrapCall<T>(fn: () => Promise<WorkGroupResult<T>>): Promise<WorkGroupResult<T>> {
    try { return await fn(); } catch (err: unknown) {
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
    const denied = checkDeviceWorkGroupAccess(identity);
    return denied !== null ? Promise.resolve(denied) : this.wrapCall(() => checkWorkGroupDeviceImpl(this.opContext(), input));
  }

  spawnWorkGroup(identity: Identity, input: SpawnWorkGroupInput): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
    const denied = checkSpawnWorkGroupAccess(identity, input.groupId, this.roles);
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(() => spawnWorkGroupRole({
      ...this.opContext(), ...(this.opts.authService !== undefined ? { authService: this.opts.authService } : {}),
      cleanupTracker: this.cleanupTracker, roles: this.roles, aiPrograms: this.aiPrograms,
      getApiBaseUrl: this.opts.getApiBaseUrl ?? (() => FALLBACK_API_BASE_URL), logger: this.opts.logger,
    }, input));
  }

  disbandWorkGroup(identity: Identity, input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>> {
    const denied = checkDisbandWorkGroupAccess(identity, input.groupId, this.roles);
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(async () => ({
      ok: true,
      output: await disbandWorkGroupInDocs(this.opContext(), {
        groupId: input.groupId, force: input.force,
        onCleanupGroup: (refs, ctx) => this.cleanupTracker.cleanupGroup(input.groupId, refs, ctx),
      }),
    }));
  }

  reportWorkGroup(identity: Identity, input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.report");
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(async () => {
      const ctx = this.opContext();
      const [rosterDoc, listed] = await Promise.all([
        readDocOrNull(this.opts.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
        this.opts.herdrClient.listTerminals(true),
      ]);
      if (rosterDoc.value === null) return { ok: false, code: "INVALID_INPUT", field: "groupId" };
      const machineCtx = buildMachineLookupFromViews({ ...ctx, machines: listed.machines });
      const resolvedMember = resolveTerminalRef(input.from, machineCtx);
      if (!isReportFromGroupMember(rosterDoc.value, resolvedMember, listed.terminals, machineCtx)) {
        return { ok: false, code: "INVALID_INPUT", field: "from" };
      }
      const compact = summarizeReportPayload(input.report);
      const outcome = await deliverWorkGroupReport({
        ...this.slotDeps(), groupId: input.groupId, fromRef: input.from, resolvedMember,
        role: findMemberRoleFromTerminals(listed.terminals, resolvedMember),
        seq: input.seq, kind: compact.kind, summary: compact.summary, links: compact.links,
        recoveredFromLabel: false, nowIso: ctx.nowIso, machineCtx, onReportAdvanced: (gid) => { this.notifyWaiters(gid); },
      });
      return outcome.ok
        ? { ok: true, output: { groupId: input.groupId, seq: input.seq, deliveredReportSeq: outcome.deliveredReportSeq, deduplicated: outcome.deduplicated } }
        : { ok: false, code: "INVALID_INPUT", field: "groupId" };
    });
  }

  waitWorkGroup(identity: Identity, input: WaitWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.wait");
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(async () => {
      if (this.opts.herdrClient.waitTerminal === undefined) throw new DocBackendUnavailableError("waitTerminal unavailable");
      const [rosterDoc, machineCtx] = await Promise.all([
        readDocOrNull(this.opts.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
        this.freshMachineLookup(),
      ]);
      if (rosterDoc.value === null) return { ok: false, code: "INVALID_INPUT", field: "groupId" };
      const waitRes = await this.raceTerminalWait(input.groupId, resolveTerminalRef(rosterDoc.value.leadTerminalId, machineCtx).address, input.timeoutSeconds, signal);
      const inboxDoc = await readDocOrNull(this.opts.herdrClient, workGroupInboxDocName(input.groupId), (raw) => WorkGroupInboxDocSchema.parse(raw));
      return { ok: true, output: { groupId: input.groupId, ...waitRes, unreadCount: (inboxDoc.value?.entries ?? []).filter((e) => !e.read).length } };
    });
  }

  private async raceTerminalWait(
    groupId: WorkGroupDocGroupId, leadAddress: string, timeoutSeconds: number, signal?: AbortSignal,
  ): Promise<{ readonly ended: boolean; readonly reason: string; readonly terminal: string | null }> {
    if (this.opts.herdrClient.waitTerminal === undefined) throw new DocBackendUnavailableError("waitTerminal unavailable");
    if (signal?.aborted === true) return { ended: false, reason: "aborted", terminal: null };
    let detach = (): void => undefined;
    const wakeOrAbort = new Promise<{ readonly ended: boolean; readonly reason: string; readonly terminal: string | null }>((resolveWake) => {
      const onReport = (): void => { resolveWake({ ended: false, reason: "report_received", terminal: null }); };
      const onAbort = (): void => { resolveWake({ ended: false, reason: "aborted", terminal: null }); };
      let set = this.waitListeners.get(groupId);
      if (set === undefined) { set = new Set(); this.waitListeners.set(groupId, set); }
      set.add(onReport);
      signal?.addEventListener("abort", onAbort, { once: true });
      detach = (): void => { set.delete(onReport); signal?.removeEventListener("abort", onAbort); };
    });
    try {
      const hcWait = this.opts.herdrClient.waitTerminal({ terminal: leadAddress, children: "any", timeout: timeoutSeconds })
        .then((res) => ({ ended: res.ended, reason: res.reason, terminal: res.terminal ?? null }));
      return await Promise.race([hcWait, wakeOrAbort]);
    } finally { detach(); }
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

  async handleHerdrSnapshot(snapshot: HerdrSnapshotPayload): Promise<void> {
    try {
      const ctx = this.opContext();
      const listed = await this.opts.herdrClient.listTerminals(true);
      const strictCtx = buildStrictMachineLookupFromViews({ ...ctx, machines: listed.machines });
      await reconcileSlotsInDoc(this.slotDeps(), strictCtx, listed.terminals);
      await this.cleanupTracker.reconcileLiveTerminals(listed.terminals, strictCtx);
      const machineCtx = buildMachineLookupFromViews({ ...ctx, machines: listed.machines });
      for (const terminal of snapshot.terminals) {
        try {
          await reconcileSingleTerminalReport({
            ...this.slotDeps(), address: terminal.address, labels: terminal.labels, machineCtx, nowIso: ctx.nowIso,
            onReportAdvanced: (gid) => { this.notifyWaiters(gid); },
          });
        } catch (err: unknown) {
          this.opts.logger.warn("work_group_snapshot_terminal_reconcile_failed", { terminal: terminal.address, error: err instanceof Error ? err.message : String(err) });
        }
      }
    } catch (err: unknown) {
      this.opts.logger.warn("work_group_snapshot_reconcile_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  async handleHerdrFactEvent(event: HerdrFactEvent): Promise<void> {
    try {
      const ctx = this.opContext();
      if (event.type === "finished" || event.type === "removed") {
        const listed = await this.opts.herdrClient.listTerminals(true);
        const strictCtx = buildStrictMachineLookupFromViews({ ...ctx, machines: listed.machines });
        await reconcileSlotsInDoc(this.slotDeps(), strictCtx, listed.terminals);
        if (event.terminal !== null) {
          await this.cleanupTracker.cleanupTerminalRef(event.terminal, buildMachineLookupFromViews({ ...ctx, machines: listed.machines }));
        }
        await this.cleanupTracker.reconcileLiveTerminals(listed.terminals, strictCtx);
        return;
      }
      if (event.terminal === null) return;
      const labels = extractLabelsFromFactEvent(event);
      if (labels === null) return;
      await reconcileSingleTerminalReport({
        ...this.slotDeps(), address: event.terminal, labels, machineCtx: await this.freshMachineLookup(), nowIso: ctx.nowIso,
        onReportAdvanced: (gid) => { this.notifyWaiters(gid); },
      });
    } catch (err: unknown) {
      this.opts.logger.warn("work_group_event_reconcile_failed", { eventType: event.type, error: err instanceof Error ? err.message : String(err) });
    }
  }

  close(): void {
    for (const set of this.waitListeners.values()) for (const fn of [...set]) fn();
    this.waitListeners.clear();
  }
}

export function createWorkGroupService(options: WorkGroupServiceOptions): WorkGroupService {
  return new WorkGroupServiceImpl(options);
}
