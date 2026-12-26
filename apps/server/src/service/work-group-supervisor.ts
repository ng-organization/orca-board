import {
  DEFAULT_ORCHESTRATION_LIMITS,
  type AccountBindingEntry,
  type AgentId,
  type AiProgramEntry,
  type GetWatchdogStatusOutput,
  type MainAheadWatchEntry,
  type OrchestrationLimits,
  type RoleEntry,
  type SupervisorNotice,
  type WaitAllWorkGroupsOutput,
  type WorkGroupDocGroupId,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { KnownCommandRule } from "../adapters/config-schema.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { GitRunner } from "../adapters/project-resolver-git.ts";
import { getWatchdogSessionEndsIfPresent } from "../adapters/sqlite/sqlite-watchdog-session-ends.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import type { LiveOrchestrationTables } from "./orchestration-config-holder.ts";
import { createWorktreeReapGate } from "./work-group-gc-sweep.ts";
import type { QuotaService } from "./quota-service.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import type { AccountSelectionRuntime } from "./work-group-account-runtime.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { BackgroundWaitTracker } from "./background-wait-tracker.ts";
import { DeliveredReportMarks } from "./work-group-inbox-read.ts";
import { LiaisonBacklog } from "./work-group-liaison-backlog.ts";
import { findLeadTerminal } from "./work-group-supervisor-quota.ts";
import { QuotaRelaunchThrottle } from "./work-group-supervisor-relaunch.ts";
import { runSupervisorScan, type SupervisorScanDeps } from "./work-group-supervisor-scan.ts";
import { sameTerminalRef } from "./work-group-terminal-address.ts";
import { createWatchdogPatrolState, runWholeMachinePatrol, type WatchdogPushNotice } from "./watchdog-patrol.ts";
import { createWatchdogSessionEndStore, type WatchdogSessionEndReason } from "./watchdog-session-end.ts";

const MAX_RETAINED_DEDUPE_KEYS = 5_000;
const MS_PER_SECOND = 1_000;

/** 继承的几样是巡检里关人和清理及过信任框要用的：现查对话编号；正在起、还没送到任务的人不关；桌面工人注册表路径；查项目的解析器。 */
export interface WorkGroupSupervisorOptions extends Pick<SupervisorScanDeps, "sessionLocator" | "activeSpawningAgentIds" | "desktopRegistryPath" | "projectResolver"> {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: Pick<BoardService, "listMachineStates"> & Partial<Pick<BoardService, "listAgents" | "pollMachinesOnce">>;
  readonly store: Pick<StoragePort, "ensureMachineCode"> & Partial<Pick<StoragePort, "getAgentRecord">>;
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly accountBindings: readonly AccountBindingEntry[];
  /** 当前生效的编排配置；给了就每一轮开头取一次，上面三张表不再看。 */
  readonly getOrchestration?: () => Pick<LiveOrchestrationTables, "roles" | "aiPrograms" | "accountBindings">;
  readonly quotaService?: QuotaService;
  readonly quoteSync?: WorkGroupQuoteSync;
  readonly authService?: AuthService;
  readonly accountRuntime?: AccountSelectionRuntime;
  readonly cleanupTracker?: WorkGroupCleanupTracker;
  readonly getApiBaseUrl?: () => string;
  readonly getRemoteApiBaseUrl?: () => string | null;
  readonly allowInsecureRemoteSpawnUrl?: boolean;
  readonly limits?: OrchestrationLimits;
  readonly mainAheadWatches?: readonly MainAheadWatchEntry[];
  readonly getLocalCoreId: () => string | null;
  readonly knownCommands?: readonly KnownCommandRule[];
  readonly runGit?: GitRunner;
  readonly enablePeriodicPatrol?: boolean;
  readonly logger: ServerLogger;
  readonly now?: () => Date;
}

export interface WaitAllNoticeFilter {
  readonly permittedGroupIds: ReadonlySet<WorkGroupDocGroupId> | null;
  readonly requestedGroupIds: ReadonlySet<WorkGroupDocGroupId> | null;
  readonly includeMainAhead: boolean;
}

export interface SupervisorWaitAllRequest {
  readonly timeoutSeconds: number;
  readonly includeMainAhead: boolean;
  readonly requestedGroupIds: readonly WorkGroupDocGroupId[] | undefined;
  readonly resolvePermittedGroupIds: (rosters: readonly WorkGroupRosterDoc[]) => ReadonlySet<WorkGroupDocGroupId> | null;
}

interface PendingWaiter {
  readonly resolveFilter: () => WaitAllNoticeFilter;
  readonly wake: (output: WaitAllWorkGroupsOutput) => void;
}

function trimSet(set: Set<string>, limit: number): void {
  while (set.size > limit) {
    const first = set.values().next().value;
    if (first === undefined) break;
    set.delete(first);
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function noticeMatchesFilter(notice: SupervisorNotice, filter: WaitAllNoticeFilter): boolean {
  if (notice.kind === "main_ahead") {
    return filter.includeMainAhead;
  }
  if (notice.groupId === undefined) return true;
  if (filter.permittedGroupIds !== null && !filter.permittedGroupIds.has(notice.groupId)) {
    return false;
  }
  if (filter.requestedGroupIds !== null && !filter.requestedGroupIds.has(notice.groupId)) {
    return false;
  }
  return true;
}

export class WorkGroupSupervisor {
  private readonly scanDeps: SupervisorScanDeps;
  private readonly store: WorkGroupSupervisorOptions["store"];
  private readonly getOrchestration: WorkGroupSupervisorOptions["getOrchestration"];
  private readonly knownCommands: readonly KnownCommandRule[] | undefined;
  private readonly logger: ServerLogger;
  private readonly marks: DeliveredReportMarks;
  private readonly seenNoticeKeys = new Set<string>();
  private readonly legacyCoveredLeadEvents = new Set<string>();
  private readonly liaison: LiaisonBacklog;
  private readonly patrolState = createWatchdogPatrolState();
  private readonly sessionEndStore: ReturnType<typeof createWatchdogSessionEndStore>;
  private pushOwner: ((notice: WatchdogPushNotice) => Promise<boolean>) | undefined;
  private readonly pendingNotices = new Map<string, SupervisorNotice>();
  private readonly waiters = new Set<PendingWaiter>();
  private lastRosters: readonly WorkGroupRosterDoc[] = [];
  private inFlightScan: Promise<void> | null = null;
  private queuedScan: Promise<void> | null = null;
  private queuedIncludeMainAhead = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private lastScan: { readonly at: string; readonly examinedCount: number } | null = null;

  constructor(options: WorkGroupSupervisorOptions) {
    const limits = options.limits ?? DEFAULT_ORCHESTRATION_LIMITS;
    const now = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.store = options.store;
    this.sessionEndStore = createWatchdogSessionEndStore(
      getWatchdogSessionEndsIfPresent(options.store),
    );
    this.getOrchestration = options.getOrchestration;
    this.knownCommands = options.knownCommands;
    this.scanDeps = {
      herdrClient: options.herdrClient,
      herdrDispatch: options.herdrDispatch,
      boardService: options.boardService,
      store: options.store,
      roles: options.roles,
      aiPrograms: options.aiPrograms,
      accountBindings: options.accountBindings,
      ...(options.quotaService !== undefined ? { quotaService: options.quotaService } : {}),
      ...(options.quoteSync !== undefined ? { quoteSync: options.quoteSync } : {}),
      ...(options.authService !== undefined ? { authService: options.authService } : {}),
      ...(options.projectResolver !== undefined ? { projectResolver: options.projectResolver } : {}),
      ...(options.sessionLocator !== undefined ? { sessionLocator: options.sessionLocator } : {}),
      ...(options.activeSpawningAgentIds !== undefined ? { activeSpawningAgentIds: options.activeSpawningAgentIds } : {}),
      ...(options.desktopRegistryPath !== undefined ? { desktopRegistryPath: options.desktopRegistryPath } : {}),
      gcGate: createWorktreeReapGate({ gapSeconds: limits.gcSweepGapSeconds, nowMs: () => now().getTime() }),
      ...(options.accountRuntime !== undefined ? { accountRuntime: options.accountRuntime } : {}),
      ...(options.cleanupTracker !== undefined ? { cleanupTracker: options.cleanupTracker } : {}),
      ...(options.getApiBaseUrl !== undefined ? { getApiBaseUrl: options.getApiBaseUrl } : {}),
      ...(options.getRemoteApiBaseUrl !== undefined ? { getRemoteApiBaseUrl: options.getRemoteApiBaseUrl } : {}),
      ...(options.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: options.allowInsecureRemoteSpawnUrl } : {}),
      limits,
      mainAheadWatches: options.mainAheadWatches ?? [],
      getLocalCoreId: options.getLocalCoreId,
      throttle: new QuotaRelaunchThrottle({
        gapMinutes: limits.quotaRelaunchGapMinutes,
        nowMs: () => now().getTime(),
      }),
      seenHeadByWatchId: new Map<string, string>(),
      backgroundWaitTracker: new BackgroundWaitTracker(),
      unavailableStopLogKeys: new Map<AgentId, string>(),
      ...(options.runGit !== undefined ? { runGit: options.runGit } : {}),
      logger: options.logger,
      now,
    };
    this.marks = new DeliveredReportMarks(this.scanDeps);
    this.liaison = new LiaisonBacklog(this.scanDeps);
    if (options.enablePeriodicPatrol !== false) {
      const intervalMs = Math.max(1, limits.supervisorIntervalSeconds) * MS_PER_SECOND;
      this.timer = setInterval(() => {
        this.runPatrolInBackground(true);
      }, intervalMs);
      this.timer.unref();
    }
  }

  private isClosed(): boolean {
    return this.closed;
  }

  private runPatrolInBackground(includeMainAhead: boolean): void {
    this.patrol({ includeMainAhead }).catch((err: unknown) => {
      this.logger.warn("supervisor_background_patrol_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private ingestNotices(notices: readonly SupervisorNotice[]): readonly SupervisorNotice[] {
    const added: SupervisorNotice[] = [];
    for (const notice of notices) {
      if (this.seenNoticeKeys.has(notice.dedupeKey)) continue;
      this.seenNoticeKeys.add(notice.dedupeKey);
      this.pendingNotices.set(notice.dedupeKey, notice);
      added.push(notice);
    }
    trimSet(this.seenNoticeKeys, MAX_RETAINED_DEDUPE_KEYS);
    trimSet(this.liaison.pushedKeys, MAX_RETAINED_DEDUPE_KEYS);
    return added;
  }

  private consumeMatching(filter: WaitAllNoticeFilter): SupervisorNotice[] {
    const taken = this.marks.take(this.pendingNotices, (notice) => noticeMatchesFilter(notice, filter));
    this.liaison.forget(taken);
    return taken;
  }

  private wakeMatchingWaiters(): void {
    if (this.waiters.size === 0 || this.pendingNotices.size === 0) return;
    for (const waiter of [...this.waiters]) {
      const matched = this.consumeMatching(waiter.resolveFilter());
      if (matched.length > 0) {
        this.waiters.delete(waiter);
        waiter.wake({ timedOut: false, reason: "notices", notices: matched });
      }
    }
  }

  /** 这一轮用的依赖。只挑三张表：当前配置里还有 limits 等别的项，那些改了要重启。 */
  private roundDeps(): SupervisorScanDeps {
    if (this.getOrchestration === undefined) return this.scanDeps;
    const { roles, aiPrograms, accountBindings } = this.getOrchestration();
    return { ...this.scanDeps, roles, aiPrograms, accountBindings };
  }

  private recordLegacyCoveredLeadEvents(notices: readonly SupervisorNotice[]): void {
    for (const notice of notices) {
      const ref = notice.terminal;
      if (ref === undefined || ref.length === 0) continue;
      if (notice.kind === "lead_stalled") this.legacyCoveredLeadEvents.add(`${ref}|silent_timeout`);
      else if (notice.kind === "lead_error") this.legacyCoveredLeadEvents.add(`${ref}|terminal_error`);
      else if (notice.kind === "lead_missing") this.legacyCoveredLeadEvents.add(`${ref}|unexpected_exit`);
      else if (notice.kind === "quota_relaunched" || notice.kind === "quota_relaunch_failed") {
        this.legacyCoveredLeadEvents.add(`${ref}|quota_prompt`);
      }
    }
    trimSet(this.legacyCoveredLeadEvents, MAX_RETAINED_DEDUPE_KEYS);
  }

  private async executeSingleScan(includeMainAhead: boolean): Promise<void> {
    if (this.isClosed()) return;
    const at = this.scanDeps.now().toISOString();
    try {
      const outcome = await runSupervisorScan(this.roundDeps(), { includeMainAhead });
      if (this.isClosed()) return;
      this.lastRosters = outcome.rosters;
      const machineCtx = outcome.machineCtx;
      const examined = outcome.rosters.map((roster) =>
        findLeadTerminal(
          outcome.terminals,
          roster.leadTerminalId,
          machineCtx !== undefined
            ? (address, ref) => sameTerminalRef(address, ref, machineCtx)
            : undefined,
        )?.address,
      );
      const leadCount = new Set(examined.filter((address) => address !== undefined)).size;
      this.lastScan = { at, examinedCount: leadCount };
      const pushedToLiaison = await this.liaison.push(this.ingestNotices(outcome.notices), outcome);
      this.recordLegacyCoveredLeadEvents(pushedToLiaison);
      this.marks.delivered(pushedToLiaison);
      this.wakeMatchingWaiters();
      await this.marks.flush();
      if (this.pushOwner !== undefined && !this.isClosed()) {
        try {
          await runWholeMachinePatrol(
            {
              herdrClient: this.scanDeps.herdrClient,
              herdrDispatch: this.scanDeps.herdrDispatch,
              boardService: this.scanDeps.boardService,
              store: this.store,
              ...(this.knownCommands !== undefined ? { knownCommands: this.knownCommands } : {}),
              limits: this.scanDeps.limits,
              state: this.patrolState,
              sessionEndStore: this.sessionEndStore,
              legacyCoveredLeadEvents: this.legacyCoveredLeadEvents,
              pushOwner: this.pushOwner,
              logger: this.logger,
              nowMs: this.scanDeps.now().getTime(),
            },
            outcome.terminals,
            outcome.rosters,
          );
        } catch (err: unknown) {
          this.logger.warn("watchdog_patrol_failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err: unknown) {
      this.logger.warn("supervisor_patrol_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Serializes patrol runs while guaranteeing callers observe a full scan
   * executed after they requested it (coalescing concurrent queued callers).
   */
  patrol(options: { readonly includeMainAhead: boolean }): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.inFlightScan === null) {
      const run = this.executeSingleScan(options.includeMainAhead).finally(() => {
        this.inFlightScan = null;
      });
      this.inFlightScan = run;
      return run;
    }
    this.queuedIncludeMainAhead = this.queuedIncludeMainAhead || options.includeMainAhead;
    this.queuedScan ??= this.inFlightScan.then(() => {
      const includeMain = this.queuedIncludeMainAhead;
      this.queuedIncludeMainAhead = false;
      this.queuedScan = null;
      return this.patrol({ includeMainAhead: includeMain });
    });
    return this.queuedScan;
  }

  /** A scan examines each group's lead terminal, so the count covers leads found in the last completed scan. */
  readStatus(): GetWatchdogStatusOutput {
    return {
      running: this.timer !== null,
      lastScanAt: this.lastScan?.at ?? null,
      monitoredTerminalCount: this.lastScan?.examinedCount ?? 0,
      stallMinutes: this.scanDeps.limits.stallMinutes,
    };
  }

  triggerEventPatrol(): void {
    if (this.isClosed()) return;
    this.runPatrolInBackground(false);
  }

  recordSessionEnd(terminalId: string, reason: WatchdogSessionEndReason): void {
    this.sessionEndStore.record(terminalId, reason, this.scanDeps.now().getTime());
  }

  getSessionEndReason(terminalId: string): WatchdogSessionEndReason | null {
    return this.sessionEndStore.get(terminalId);
  }

  shouldSuppressHelperDialogPush(terminalId: string, waitingKind: string | null): boolean {
    return waitingKind !== "login" && this.patrolState.suppressedHelperTerminalIds.has(terminalId);
  }

  setOwnerPush(push: (notice: WatchdogPushNotice) => Promise<boolean>): void {
    this.pushOwner = push;
  }

  async waitAll(
    request: SupervisorWaitAllRequest,
    signal?: AbortSignal,
  ): Promise<WaitAllWorkGroupsOutput> {
    if (this.isClosed() || isAborted(signal)) {
      return { timedOut: false, reason: "aborted", notices: [] };
    }
    const requestedSet =
      request.requestedGroupIds !== undefined ? new Set(request.requestedGroupIds) : null;
    const resolveFilter = (): WaitAllNoticeFilter => ({
      permittedGroupIds: request.resolvePermittedGroupIds(this.lastRosters),
      requestedGroupIds: requestedSet,
      includeMainAhead: request.includeMainAhead,
    });

    await this.patrol({ includeMainAhead: request.includeMainAhead });
    if (this.isClosed() || isAborted(signal)) {
      return { timedOut: false, reason: "aborted", notices: [] };
    }
    const immediate = this.consumeMatching(resolveFilter());
    if (immediate.length > 0) {
      return { timedOut: false, reason: "notices", notices: immediate };
    }

    const timeoutMs = Math.max(1, Math.round(request.timeoutSeconds * MS_PER_SECOND));
    return new Promise<WaitAllWorkGroupsOutput>((resolveWait) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const finish = (output: WaitAllWorkGroupsOutput): void => {
        if (settled) return;
        settled = true;
        this.waiters.delete(waiter);
        if (timeoutHandle !== null) clearTimeout(timeoutHandle);
        signal?.removeEventListener("abort", onAbort);
        resolveWait(output);
      };
      const onAbort = (): void => {
        finish({ timedOut: false, reason: "aborted", notices: [] });
      };
      const waiter: PendingWaiter = { resolveFilter, wake: finish };
      this.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      timeoutHandle = setTimeout(() => {
        finish({ timedOut: true, reason: "timeout", notices: [] });
      }, timeoutMs);
      timeoutHandle.unref();
    });
  }

  close(): void {
    this.closed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const waiter of [...this.waiters]) {
      waiter.wake({ timedOut: false, reason: "aborted", notices: [] });
    }
    this.waiters.clear();
  }
}
