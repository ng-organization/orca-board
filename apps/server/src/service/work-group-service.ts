import {
  WorkGroupInboxDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type AcquireSlotInput, type AcquireSlotOutput, type DisbandWorkGroupInput, type DisbandWorkGroupOutput,
  type GetWorkGroupInput, type GetWorkGroupOutput, type ListSlotsOutput, type ListWorkGroupsOutput,
  type ReleaseSlotInput, type ReleaseSlotOutput, type ReportWorkGroupInput, type ReportWorkGroupOutput,
  type StartWorkGroupInput, type StartWorkGroupOutput, type WaitWorkGroupInput, type WaitWorkGroupOutput,
  type WorkGroupDocGroupId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrFactEvent, HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { DocBackendUnavailableError, readDocOrNull } from "./work-group-doc-cas.ts";
import { deliverWorkGroupReport, findMemberRoleFromTerminals, summarizeReportPayload } from "./work-group-inbox.ts";
import { extractLabelsFromFactEvent, reconcileSingleTerminalReport } from "./work-group-report-labels.ts";
import {
  disbandWorkGroupInDocs, getWorkGroupFromDocs, listWorkGroupsFromDocs, startWorkGroupInDocs, type RosterOpContext,
} from "./work-group-roster-ops.ts";
import { acquireSlotInDoc, listSlotsFromDoc, reconcileSlotsInDoc, releaseSlotInDoc } from "./work-group-slots.ts";
import { buildMachineLookupFromViews, loadFreshMachineLookup, resolveTerminalRef } from "./work-group-terminal-address.ts";

export type WorkGroupServiceError =
  | { readonly ok: false; readonly code: "INVALID_INPUT"; readonly field?: string }
  | { readonly ok: false; readonly code: "BACKEND_UNAVAILABLE" };

export type WorkGroupResult<T> = { readonly ok: true; readonly output: T } | WorkGroupServiceError;

export interface WorkGroupServiceOptions {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly configVersion: string;
  readonly logger: ServerLogger;
  readonly now?: () => Date;
}

export interface WorkGroupService {
  startWorkGroup(input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>>;
  listWorkGroups(): Promise<WorkGroupResult<ListWorkGroupsOutput>>;
  getWorkGroup(input: GetWorkGroupInput): Promise<WorkGroupResult<GetWorkGroupOutput>>;
  reportWorkGroup(input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>>;
  waitWorkGroup(input: WaitWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitWorkGroupOutput>>;
  disbandWorkGroup(input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>>;
  acquireSlot(input: AcquireSlotInput): Promise<WorkGroupResult<AcquireSlotOutput>>;
  releaseSlot(input: ReleaseSlotInput): Promise<WorkGroupResult<ReleaseSlotOutput>>;
  listSlots(): Promise<WorkGroupResult<ListSlotsOutput>>;
  handleHerdrSnapshot(snapshot: HerdrSnapshotPayload): Promise<void>;
  handleHerdrFactEvent(event: HerdrFactEvent): Promise<void>;
  close(): void;
}

class WorkGroupServiceImpl implements WorkGroupService {
  private readonly opts: WorkGroupServiceOptions;
  private readonly now: () => Date;
  private readonly waitListeners = new Map<WorkGroupDocGroupId, Set<() => void>>();

  constructor(options: WorkGroupServiceOptions) {
    this.opts = options;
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

  startWorkGroup(input: StartWorkGroupInput): Promise<WorkGroupResult<StartWorkGroupOutput>> {
    return this.wrapCall(async () => ({ ok: true, output: await startWorkGroupInDocs(this.opContext(), input) }));
  }

  listWorkGroups(): Promise<WorkGroupResult<ListWorkGroupsOutput>> {
    return this.wrapCall(async () => ({ ok: true, output: await listWorkGroupsFromDocs(this.opContext()) }));
  }

  getWorkGroup(input: GetWorkGroupInput): Promise<WorkGroupResult<GetWorkGroupOutput>> {
    return this.wrapCall(async () => {
      const output = await getWorkGroupFromDocs(this.opContext(), input.groupId);
      return output !== null ? { ok: true, output } : { ok: false, code: "INVALID_INPUT", field: "groupId" };
    });
  }

  disbandWorkGroup(input: DisbandWorkGroupInput): Promise<WorkGroupResult<DisbandWorkGroupOutput>> {
    return this.wrapCall(async () => ({ ok: true, output: await disbandWorkGroupInDocs(this.opContext(), input.groupId) }));
  }

  reportWorkGroup(input: ReportWorkGroupInput): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
    return this.wrapCall(async () => {
      const nowIso = this.now().toISOString();
      const listed = await this.opts.herdrClient.listTerminals(true);
      const machineCtx = buildMachineLookupFromViews({
        boardService: this.opts.boardService, store: this.opts.store, machines: listed.machines, nowIso,
      });
      const resolvedMember = resolveTerminalRef(input.from, machineCtx);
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

  waitWorkGroup(input: WaitWorkGroupInput, signal?: AbortSignal): Promise<WorkGroupResult<WaitWorkGroupOutput>> {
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
    let detach = (): void => undefined;
    const inboxWake = new Promise<{ readonly ended: boolean; readonly reason: string; readonly terminal: string | null }>((resolveWake) => {
      const onWake = (): void => { resolveWake({ ended: false, reason: "report_received", terminal: null }); };
      let set = this.waitListeners.get(groupId);
      if (set === undefined) { set = new Set(); this.waitListeners.set(groupId, set); }
      set.add(onWake);
      signal?.addEventListener("abort", onWake, { once: true });
      detach = (): void => { set.delete(onWake); signal?.removeEventListener("abort", onWake); };
    });
    try {
      const hcWait = this.opts.herdrClient.waitTerminal({ terminal: leadAddress, children: "any", timeout: timeoutSeconds })
        .then((res) => ({ ended: res.ended, reason: res.reason, terminal: res.terminal ?? null }));
      return await Promise.race([hcWait, inboxWake]);
    } finally {
      detach();
    }
  }

  acquireSlot(input: AcquireSlotInput): Promise<WorkGroupResult<AcquireSlotOutput>> {
    return this.wrapCall(async () => ({ ok: true, output: await acquireSlotInDoc(this.slotDeps(), input, await this.freshMachineLookup()) }));
  }

  releaseSlot(input: ReleaseSlotInput): Promise<WorkGroupResult<ReleaseSlotOutput>> {
    return this.wrapCall(async () => {
      const outcome = await releaseSlotInDoc(this.slotDeps(), input, await this.freshMachineLookup());
      return outcome.ok ? { ok: true, output: outcome.output } : { ok: false, code: "INVALID_INPUT", field: "force" };
    });
  }

  listSlots(): Promise<WorkGroupResult<ListSlotsOutput>> {
    return this.wrapCall(async () => ({ ok: true, output: await listSlotsFromDoc(this.opts.herdrClient, await this.freshMachineLookup()) }));
  }

  async handleHerdrSnapshot(snapshot: HerdrSnapshotPayload): Promise<void> {
    try {
      const nowIso = this.now().toISOString();
      const machineCtx = buildMachineLookupFromViews({
        boardService: this.opts.boardService, store: this.opts.store, machines: snapshot.machines, nowIso,
      });
      await reconcileSlotsInDoc(this.slotDeps(), machineCtx, snapshot.terminals);
      for (const terminal of snapshot.terminals) {
        await reconcileSingleTerminalReport({
          ...this.slotDeps(), address: terminal.address, labels: terminal.labels, machineCtx, nowIso,
          onReportAdvanced: (gid) => { this.notifyWaiters(gid); },
        });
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
        const machineCtx = buildMachineLookupFromViews({
          boardService: this.opts.boardService, store: this.opts.store, machines: listed.machines, nowIso,
        });
        await reconcileSlotsInDoc(this.slotDeps(), machineCtx, listed.terminals);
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
        eventType: event.type,
        error: err instanceof Error ? err.message : String(err),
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
