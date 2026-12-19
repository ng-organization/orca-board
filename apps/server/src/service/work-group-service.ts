import {
  WorkGroupInboxDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type AcquireSlotInput, type AcquireSlotOutput, type DisbandWorkGroupInput, type DisbandWorkGroupOutput,
  type GetWorkGroupInput, type GetWorkGroupOutput, type Identity, type ListSlotsOutput, type ListWorkGroupsOutput,
  type ReleaseSlotInput, type ReleaseSlotOutput, type ReportWorkGroupInput, type ReportWorkGroupOutput,
  type RoleEntry, type StartWorkGroupInput, type StartWorkGroupOutput, type WaitWorkGroupInput, type WaitWorkGroupOutput,
  type WorkGroupDocGroupId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrFactEvent, HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import {
  checkDisbandWorkGroupAccess, checkForceReleaseAccess, checkGroupAccess, checkStartWorkGroupAccess,
  extractCallerDocGroupId, forbiddenError, isCallerGroupHolder, isReportFromGroupMember, isValidMasterLeadTerminal,
  type WorkGroupResult, type WorkGroupServiceError,
} from "./work-group-access.ts";
import { DocBackendUnavailableError, readDocOrNull } from "./work-group-doc-cas.ts";
import { deliverWorkGroupReport, findMemberRoleFromTerminals, summarizeReportPayload } from "./work-group-inbox.ts";
import { extractLabelsFromFactEvent, reconcileSingleTerminalReport } from "./work-group-report-labels.ts";
import {
  disbandWorkGroupInDocs, getWorkGroupFromDocs, listWorkGroupsFromDocs, startWorkGroupInDocs, type RosterOpContext,
} from "./work-group-roster-ops.ts";
import { acquireSlotInDoc, listSlotsFromDoc, reconcileSlotsInDoc, releaseSlotInDoc } from "./work-group-slots.ts";
import {
  buildMachineLookupFromViews, buildStrictMachineLookupFromViews, loadFreshMachineLookup, resolveTerminalRef,
} from "./work-group-terminal-address.ts";

export type { WorkGroupResult, WorkGroupServiceError };

export interface WorkGroupServiceOptions {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly configVersion: string;
  readonly roles?: readonly RoleEntry[];
  readonly logger: ServerLogger;
  readonly now?: () => Date;
}

export interface WorkGroupService {
  startWorkGroup(identity: Identity, input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>>;
  listWorkGroups(identity: Identity): Promise<WorkGroupResult<ListWorkGroupsOutput>>;
  getWorkGroup(identity: Identity, input: GetWorkGroupInput): Promise<WorkGroupResult<GetWorkGroupOutput>>;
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
  private readonly now: () => Date;
  private readonly waitListeners = new Map<WorkGroupDocGroupId, Set<() => void>>();

  constructor(options: WorkGroupServiceOptions) {
    this.opts = options;
    this.roles = options.roles ?? [];
    this.now = options.now ?? (() => new Date());
  }

  private opContext(): RosterOpContext {
    return {
      herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch,
      boardService: this.opts.boardService, store: this.opts.store,
      configVersion: this.opts.configVersion, nowIso: this.now().toISOString(),
    };
  }

  private slotDeps() {
    return { herdrClient: this.opts.herdrClient, herdrDispatch: this.opts.herdrDispatch };
  }

  private freshMachineLookup() {
    return loadFreshMachineLookup({
      herdrClient: this.opts.herdrClient, boardService: this.opts.boardService,
      store: this.opts.store, nowIso: this.now().toISOString(),
    });
  }

  private notifyWaiters(groupId: WorkGroupDocGroupId): void {
    const listeners = this.waitListeners.get(groupId);
    if (listeners === undefined) return;
    for (const fn of [...listeners]) fn();
  }

  private async wrapCall<T>(fn: () => Promise<WorkGroupResult<T>>): Promise<WorkGroupResult<T>> {
    try {
      return await fn();
    } catch (err: unknown) {
      this.opts.logger.warn("work_group_service_error", { error: err instanceof Error ? err.message : String(err) });
      return { ok: false, code: "BACKEND_UNAVAILABLE" };
    }
  }

  startWorkGroup(identity: Identity, input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>> {
    const denied = checkStartWorkGroupAccess(identity, input.projectId, this.roles);
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(async () => {
      const listed = await this.opts.herdrClient.listTerminals(true);
      const machineCtx = buildMachineLookupFromViews({
        boardService: this.opts.boardService, store: this.opts.store, machines: listed.machines, nowIso: this.now().toISOString(),
      });
      if (!isValidMasterLeadTerminal(input.leadTerminalId, listed.terminals, machineCtx)) {
        return { ok: false, code: "INVALID_INPUT", field: "leadTerminalId" };
      }
      return { ok: true, output: await startWorkGroupInDocs(this.opContext(), input) };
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

  disbandWorkGroup(identity: Identity, input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>> {
    const denied = checkDisbandWorkGroupAccess(identity, input.groupId, this.roles);
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(async () => ({ ok: true, output: await disbandWorkGroupInDocs(this.opContext(), input.groupId) }));
  }

  reportWorkGroup(identity: Identity, input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
    const denied = checkGroupAccess(identity, input.groupId, "workGroups.report");
    if (denied !== null) return Promise.resolve(denied);
    return this.wrapCall(async () => {
      const nowIso = this.now().toISOString();
      const [rosterDoc, listed] = await Promise.all([
        readDocOrNull(this.opts.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
        this.opts.herdrClient.listTerminals(true),
      ]);
      if (rosterDoc.value === null) return { ok: false, code: "INVALID_INPUT", field: "groupId" };
      const machineCtx = buildMachineLookupFromViews({
        boardService: this.opts.boardService, store: this.opts.store, machines: listed.machines, nowIso,
      });
      const resolvedMember = resolveTerminalRef(input.from, machineCtx);
      if (!isReportFromGroupMember(rosterDoc.value, resolvedMember, listed.terminals, machineCtx)) {
        return { ok: false, code: "INVALID_INPUT", field: "from" };
      }
      const role = findMemberRoleFromTerminals(listed.terminals, resolvedMember);
      const compact = summarizeReportPayload(input.report);
      const outcome = await deliverWorkGroupReport({
        ...this.slotDeps(), groupId: input.groupId, fromRef: input.from, resolvedMember, role,
        seq: input.seq, kind: compact.kind, summary: compact.summary, links: compact.links,
        recoveredFromLabel: false, nowIso, machineCtx, onReportAdvanced: (gid) => { this.notifyWaiters(gid); },
      });
      if (!outcome.ok) return { ok: false, code: "INVALID_INPUT", field: "groupId" };
      return {
        ok: true,
        output: { groupId: input.groupId, seq: input.seq, deliveredReportSeq: outcome.deliveredReportSeq, deduplicated: outcome.deduplicated },
      };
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
      const leadAddress = resolveTerminalRef(rosterDoc.value.leadTerminalId, machineCtx).address;
      const waitRes = await this.raceTerminalWait(input.groupId, leadAddress, input.timeoutSeconds, signal);
      const inboxDoc = await readDocOrNull(this.opts.herdrClient, workGroupInboxDocName(input.groupId), (raw) => WorkGroupInboxDocSchema.parse(raw));
      const unreadCount = (inboxDoc.value?.entries ?? []).filter((e) => !e.read).length;
      return { ok: true, output: { groupId: input.groupId, ...waitRes, unreadCount } };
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
    } finally {
      detach();
    }
  }

  private async checkSlotHolder(identity: Identity, holder: string, procedure: string): Promise<WorkGroupServiceError | null> {
    if (identity.kind !== "role") return null;
    const owns = await isCallerGroupHolder({
      identity, holder, herdrClient: this.opts.herdrClient,
      boardService: this.opts.boardService, store: this.opts.store, nowIso: this.now().toISOString(),
    });
    return owns ? null : forbiddenError(identity, procedure);
  }

  acquireSlot(identity: Identity, input: AcquireSlotInput): Promise<WorkGroupResult<AcquireSlotOutput>> {
    if (identity.kind === "standalone_agent") return Promise.resolve(forbiddenError(identity, "slots.acquire"));
    return this.wrapCall(async () => {
      const denied = await this.checkSlotHolder(identity, input.holder, "slots.acquire");
      if (denied !== null) return denied;
      return { ok: true, output: await acquireSlotInDoc(this.slotDeps(), input, await this.freshMachineLookup()) };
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
      const nowIso = this.now().toISOString();
      const listed = await this.opts.herdrClient.listTerminals(true);
      const strictSlotCtx = buildStrictMachineLookupFromViews({
        boardService: this.opts.boardService, store: this.opts.store, machines: listed.machines, nowIso,
      });
      await reconcileSlotsInDoc(this.slotDeps(), strictSlotCtx, listed.terminals);
      const machineCtx = buildMachineLookupFromViews({
        boardService: this.opts.boardService, store: this.opts.store, machines: listed.machines, nowIso,
      });
      for (const terminal of snapshot.terminals) {
        try {
          await reconcileSingleTerminalReport({
            ...this.slotDeps(), address: terminal.address, labels: terminal.labels, machineCtx, nowIso,
            onReportAdvanced: (gid) => { this.notifyWaiters(gid); },
          });
        } catch (err: unknown) {
          this.opts.logger.warn("work_group_snapshot_terminal_reconcile_failed", {
            terminal: terminal.address, error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err: unknown) {
      this.opts.logger.warn("work_group_snapshot_reconcile_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  async handleHerdrFactEvent(event: HerdrFactEvent): Promise<void> {
    try {
      const nowIso = this.now().toISOString();
      if (event.type === "finished" || event.type === "removed") {
        const listed = await this.opts.herdrClient.listTerminals(true);
        const strictSlotCtx = buildStrictMachineLookupFromViews({
          boardService: this.opts.boardService, store: this.opts.store, machines: listed.machines, nowIso,
        });
        await reconcileSlotsInDoc(this.slotDeps(), strictSlotCtx, listed.terminals);
        return;
      }
      if (event.terminal === null) return;
      const labels = extractLabelsFromFactEvent(event);
      if (labels === null) return;
      const machineCtx = await this.freshMachineLookup();
      await reconcileSingleTerminalReport({
        ...this.slotDeps(), address: event.terminal, labels, machineCtx, nowIso,
        onReportAdvanced: (gid) => { this.notifyWaiters(gid); },
      });
    } catch (err: unknown) {
      this.opts.logger.warn("work_group_event_reconcile_failed", {
        eventType: event.type, error: err instanceof Error ? err.message : String(err),
      });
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
