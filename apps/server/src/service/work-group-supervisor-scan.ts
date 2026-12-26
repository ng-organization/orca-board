import {
  AgentIdSchema,
  LIAISON_ROLE_ID,
  ORCA_SLOTS_DOC_NAME,
  OrcaSlotsDocSchema,
  WorkGroupInboxDocSchema,
  workGroupInboxDocName,
  type AgentId,
  type AgentSummary,
  type MainAheadWatchEntry,
  type OrchestrationLimits,
  type SupervisorNotice,
  type WorkGroupInboxEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrListResult, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { GitRunner } from "../adapters/project-resolver-git.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { recognizeAgentProvider } from "./agent-recognition.ts";
import type { AuthService } from "./auth-service.ts";
import type { BackgroundWaitTracker } from "./background-wait-tracker.ts";
import type { BoardService } from "./board-service.ts";
import { resolveBoardWaitingForBackground } from "./watchdog-inspect.ts";
import { isAwaitingAnswer, tagEntryToAnswer } from "./work-group-asks.ts";
import type { DesktopRegistryPath } from "./work-group-desktop-registry.ts";
import { retryPendingLeadAndBaseStops } from "./work-group-disband-own.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { runGcSweep } from "./work-group-gc-sweep.ts";
import { checkMainAheadWatches } from "./work-group-main-ahead.ts";
import { readAllWorkGroupRosters } from "./work-group-orphan-cleanup.ts";
import type { WorktreeReapGate } from "./work-group-reap.ts";
import { isAwaitingFormalReport } from "./work-group-report-wake.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import { closeFinishedSideTerminals } from "./work-group-side-autoclose.ts";
import {
  detectDeadOrErroredLeads,
  detectStalledLeads,
} from "./work-group-supervisor-detectors.ts";
import { findLeadTerminal, isLeadWaitingOnBackground } from "./work-group-supervisor-quota.ts";
import {
  checkAndRelaunchQuotaLead,
  readQuotaOutputOutcome,
  type QuotaReadOutcome,
  type QuotaScanDeps,
} from "./work-group-supervisor-quota-scan.ts";
import {
  buildMachineLookupFromViews, buildStrictMachineLookupFromViews, resolveTerminalRef, sameTerminalRef, type MachineLookupContext,
} from "./work-group-terminal-address.ts";

export interface SupervisorScanDeps extends QuotaScanDeps {
  readonly boardService: Pick<BoardService, "listMachineStates"> & Partial<Pick<BoardService, "listAgents">>;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly authService?: AuthService;
  readonly sessionLocator?: SessionLocatorPort;
  readonly desktopRegistryPath?: DesktopRegistryPath;
  /** 正在起、还没送到任务的人：巡检里的回收不关。 */
  readonly activeSpawningAgentIds?: ReadonlySet<string>;
  readonly gcGate: WorktreeReapGate;
  readonly limits: OrchestrationLimits;
  readonly mainAheadWatches: readonly MainAheadWatchEntry[];
  readonly seenHeadByWatchId: Map<string, string>;
  readonly backgroundWaitTracker: BackgroundWaitTracker;
  readonly unavailableStopLogKeys?: Map<AgentId, string>;
  readonly skipLegacyLeadHealthNotices?: boolean;
  readonly runGit?: GitRunner;
  readonly now: () => Date;
}

export interface SupervisorScanOutput {
  readonly notices: readonly SupervisorNotice[];
  readonly terminals: readonly HerdrTerminal[];
  readonly rosters: readonly WorkGroupRosterDoc[];
  /** 还没读、只是在等正式那句、这一轮先不报的上报，按去重编号。 */
  readonly heldKeys: readonly string[];
  readonly machineCtx?: MachineLookupContext;
}

/** 占位和正式那句是同一条目编号，去重要分开：占位报过以后正式的才到，还要再报一次正式的。 */
function buildReportNotice(groupId: WorkGroupRosterDoc["groupId"], entry: WorkGroupInboxEntry): SupervisorNotice {
  return {
    kind: "report",
    dedupeKey: `report:${groupId}:${entry.id}${entry.recoveredFromLabel === true ? ":placeholder" : ""}`,
    time: entry.time,
    summary: entry.summary,
    groupId,
    terminal: entry.from,
    links: [...entry.links],
    meta: { seq: entry.seq, role: entry.role, reportKind: entry.kind, entryId: entry.id },
  };
}

async function readGroupInboxes(
  herdrClient: HerdrClientPort,
  rosters: readonly WorkGroupRosterDoc[],
): Promise<Map<WorkGroupRosterDoc["groupId"], readonly WorkGroupInboxEntry[]>> {
  const inboxes = new Map<WorkGroupRosterDoc["groupId"], readonly WorkGroupInboxEntry[]>();
  const entries = await Promise.all(
    rosters.map(async (roster) => {
      const doc = await readDocOrNull(herdrClient, workGroupInboxDocName(roster.groupId), (raw) =>
        WorkGroupInboxDocSchema.parse(raw),
      );
      return [roster.groupId, doc.value?.entries ?? []] as const;
    }),
  );
  for (const [groupId, items] of entries) inboxes.set(groupId, items);
  return inboxes;
}

function collectReportNotices(
  herdrClient: HerdrClientPort,
  rosters: readonly WorkGroupRosterDoc[],
  inboxes: ReadonlyMap<WorkGroupRosterDoc["groupId"], readonly WorkGroupInboxEntry[]>,
): Pick<SupervisorScanOutput, "notices" | "heldKeys"> {
  const notices: SupervisorNotice[] = [];
  const heldKeys: string[] = [];
  for (const roster of rosters) {
    for (const entry of inboxes.get(roster.groupId) ?? []) {
      if (entry.kind === "decide" ? !isAwaitingAnswer(entry) : entry.read) continue;
      const notice = buildReportNotice(roster.groupId, entry);
      if (entry.recoveredFromLabel === true && isAwaitingFormalReport(herdrClient, roster.groupId, entry)) heldKeys.push(notice.dedupeKey);
      else notices.push(notice);
    }
  }
  return { notices, heldKeys };
}

function readBoardAgentsByTerminalId(
  boardService: SupervisorScanDeps["boardService"],
): ReadonlyMap<string, AgentSummary> {
  if (boardService.listAgents === undefined) return new Map();
  const { projects } = boardService.listAgents({ kind: "owner" });
  return new Map(
    projects.flatMap((project) => project.agents.map((agent) => [agent.terminalId, agent] as const)),
  );
}

function logUnavailableBackgroundOnce(params: {
  readonly deps: SupervisorScanDeps;
  readonly agentId: AgentId;
  readonly groupId: WorkGroupRosterDoc["groupId"];
  readonly leadTerminalId: string;
  readonly lead: HerdrTerminal;
}): void {
  const state = params.lead.status?.state;
  const keys = params.deps.unavailableStopLogKeys;
  if (state !== "done" && state !== "error" && state !== "blocked") {
    keys?.delete(params.agentId);
    return;
  }
  const stopKey = `${state}:${String(params.lead.status_ms ?? params.lead.created_ms)}`;
  if (keys?.get(params.agentId) === stopKey) return;
  keys?.set(params.agentId, stopKey);
  params.deps.logger.warn("supervisor_lead_background_records_unavailable", {
    groupId: params.groupId,
    leadTerminalId: params.leadTerminalId,
    leadAddress: params.lead.address,
  });
}

function pruneUnavailableStopLogKeys(
  keys: Map<AgentId, string> | undefined,
  liveLeadAgentIds: ReadonlySet<AgentId>,
): void {
  if (keys === undefined) return;
  for (const agentId of keys.keys()) {
    if (!liveLeadAgentIds.has(agentId)) keys.delete(agentId);
  }
}

function shouldSkipUnavailableLead(params: {
  readonly deps: SupervisorScanDeps;
  readonly agentId: AgentId;
  readonly roster: WorkGroupRosterDoc;
  readonly lead: HerdrTerminal;
}): boolean {
  if (params.lead.records !== undefined) return false;
  const provider = recognizeAgentProvider({ terminal: params.lead, persistedProvider: null });
  if (provider === "claude_code") return false;
  logUnavailableBackgroundOnce({
    deps: params.deps,
    agentId: params.agentId,
    groupId: params.roster.groupId,
    leadTerminalId: params.roster.leadTerminalId,
    lead: params.lead,
  });
  return true;
}

function collectWaitingBackgroundGroupIds(params: {
  readonly deps: SupervisorScanDeps;
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
  readonly nowMs: number;
}): ReadonlySet<string> {
  const waiting = new Set<string>();
  const liveLeadAgentIds = new Set<AgentId>();
  const boardAgents = readBoardAgentsByTerminalId(params.deps.boardService);
  const matchesRef = (address: string, leadTerminalId: string): boolean =>
    sameTerminalRef(address, leadTerminalId, params.machineCtx);
  for (const roster of params.rosters) {
    const lead = findLeadTerminal(params.terminals, roster.leadTerminalId, matchesRef);
    if (lead === undefined || lead.state !== "live") continue;
    const resolved = resolveTerminalRef(roster.leadTerminalId, params.machineCtx);
    const parsedAgentId = AgentIdSchema.safeParse(resolved.terminalId);
    if (!parsedAgentId.success) continue;
    liveLeadAgentIds.add(parsedAgentId.data);
    if (shouldSkipUnavailableLead({ deps: params.deps, agentId: parsedAgentId.data, roster, lead })) continue;
    params.deps.unavailableStopLogKeys?.delete(parsedAgentId.data);
    const trackerWaiting = params.deps.backgroundWaitTracker.evaluate(parsedAgentId.data, lead);
    const boardWaiting = resolveBoardWaitingForBackground(boardAgents.get(resolved.terminalId), lead);
    if (isLeadWaitingOnBackground({
      lead,
      waitingByTracker: boardWaiting ?? trackerWaiting,
      backgroundWaitMinutes: params.deps.limits.backgroundWaitMinutes,
      nowMs: params.nowMs,
    })) {
      waiting.add(roster.groupId);
    }
  }
  params.deps.backgroundWaitTracker.prune(liveLeadAgentIds);
  pruneUnavailableStopLogKeys(params.deps.unavailableStopLogKeys, liveLeadAgentIds);
  return waiting;
}

async function scanQuotaNotices(params: {
  readonly deps: SupervisorScanDeps;
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly inboxes: ReadonlyMap<WorkGroupRosterDoc["groupId"], readonly WorkGroupInboxEntry[]>;
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
  readonly waitingBackgroundGroupIds: ReadonlySet<string>;
  readonly nowMs: number;
  readonly nowIso: string;
}): Promise<{
  readonly notices: readonly SupervisorNotice[];
  readonly handledQuotaGroupIds: ReadonlySet<string>;
  readonly relaunchedGroupIds: ReadonlySet<string>;
}> {
  let quotaCache: Promise<QuotaReadOutcome> | null = null;
  const getQuotaOutcome = (): Promise<QuotaReadOutcome> => {
    quotaCache ??= readQuotaOutputOutcome(params.deps.quotaService, params.deps.logger);
    return quotaCache;
  };
  const notices: SupervisorNotice[] = [];
  const handledQuotaGroupIds = new Set<string>();
  const relaunchedGroupIds = new Set<string>();
  for (const roster of params.rosters) {
    const res = await checkAndRelaunchQuotaLead({
      deps: params.deps,
      roster,
      inbox: params.inboxes.get(roster.groupId) ?? [],
      terminals: params.terminals,
      machineCtx: params.machineCtx,
      getQuotaOutcome,
      waitingForBackground: params.waitingBackgroundGroupIds.has(roster.groupId),
      nowMs: params.nowMs,
      nowIso: params.nowIso,
    });
    if (res.handledQuota) handledQuotaGroupIds.add(roster.groupId);
    if (res.relaunched) relaunchedGroupIds.add(roster.groupId);
    if (res.notice !== null) notices.push(res.notice);
  }
  return { notices, handledQuotaGroupIds, relaunchedGroupIds };
}

function collectHealthAndStallNotices(params: {
  readonly deps: SupervisorScanDeps;
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
  readonly slots: readonly { readonly scope: string; readonly holders: readonly { readonly holder: string }[] }[];
  readonly handledQuotaGroupIds: ReadonlySet<string>;
  readonly relaunchedGroupIds: ReadonlySet<string>;
  readonly waitingBackgroundGroupIds: ReadonlySet<string>;
  readonly nowMs: number;
  readonly nowIso: string;
}): SupervisorNotice[] {
  const notices: SupervisorNotice[] = [];
  const matchesRef = (address: string, leadTerminalId: string): boolean =>
    sameTerminalRef(address, leadTerminalId, params.machineCtx);
  const activeRosters = params.rosters.filter((r) => !params.relaunchedGroupIds.has(r.groupId));
  const onlineRosters = activeRosters.filter(
    (r) => !resolveTerminalRef(r.leadTerminalId, params.machineCtx).isOffline,
  );
  for (const health of detectDeadOrErroredLeads({
    rosters: onlineRosters, terminals: params.terminals, handledQuotaGroupIds: params.handledQuotaGroupIds,
    limits: { newGroupGraceSeconds: params.deps.limits.newGroupGraceSeconds }, nowMs: params.nowMs, matchesRef,
  })) {
    notices.push({ kind: health.kind, dedupeKey: health.dedupeKey, time: params.nowIso, summary: health.summary, groupId: health.groupId, terminal: health.leadRef, links: [] });
  }
  const stallRosters = activeRosters.filter((r) => !params.handledQuotaGroupIds.has(r.groupId));
  for (const stall of detectStalledLeads({
    rosters: stallRosters, terminals: params.terminals, slots: params.slots,
    waitingBackgroundGroupIds: params.waitingBackgroundGroupIds,
    limits: { stallMinutes: params.deps.limits.stallMinutes }, nowMs: params.nowMs, matchesRef,
  })) {
    notices.push({
      kind: "lead_stalled", dedupeKey: stall.dedupeKey, time: params.nowIso, summary: stall.summary,
      groupId: stall.groupId, terminal: stall.leadAddress, links: [],
      meta: { leadName: stall.leadName, idleMinutes: stall.idleMinutes, statusMs: stall.statusMs },
    });
  }
  return notices;
}

async function scanMainAheadNotices(deps: SupervisorScanDeps, nowIso: string): Promise<readonly SupervisorNotice[]> {
  if (deps.mainAheadWatches.length === 0) return [];
  const mainNotices = await checkMainAheadWatches({
    watches: deps.mainAheadWatches, seenHeadByWatchId: deps.seenHeadByWatchId,
    ...(deps.runGit !== undefined ? { runGit: deps.runGit } : {}),
  });
  return mainNotices.map((item) => ({
    kind: "main_ahead" as const, dedupeKey: item.dedupeKey, time: nowIso, summary: item.summary, links: [],
    meta: { watchId: item.watchId, repoDir: item.repoDir, deployedDir: item.deployedDir, aheadCount: item.aheadCount, latestCommit: item.latestCommit, headSha: item.headSha },
  }));
}

interface ScanSnapshot {
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly listed: HerdrListResult;
  readonly nowMs: number;
  readonly nowIso: string;
}

async function collectScanNotices(
  deps: SupervisorScanDeps, options: { readonly includeMainAhead: boolean }, snap: ScanSnapshot,
): Promise<SupervisorScanOutput> {
  const { rosters, listed, nowMs, nowIso } = snap;
  if (rosters.length === 0) {
    const mainNotices = options.includeMainAhead ? await scanMainAheadNotices(deps, nowIso) : [];
    return { notices: mainNotices, terminals: listed.terminals, rosters: [], heldKeys: [] };
  }
  const slotsDoc = await readDocOrNull(deps.herdrClient, ORCA_SLOTS_DOC_NAME, (raw) => OrcaSlotsDocSchema.parse(raw));
  const machineCtx = buildMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso });
  const inboxes = await readGroupInboxes(deps.herdrClient, rosters);
  // 趁收件箱刚读出来就算：查额度、重起负责人可能很久，等做完再问占位还等不等，正式那句可能已经到了，手里这份旧占位会被错报出去。
  const reports = collectReportNotices(deps.herdrClient, rosters, inboxes);
  const waitingBackgroundGroupIds = collectWaitingBackgroundGroupIds({ deps, rosters, terminals: listed.terminals, machineCtx, nowMs });
  const skipLegacy = deps.skipLegacyLeadHealthNotices === true;
  const quotaScan = skipLegacy
    ? { notices: [], handledQuotaGroupIds: new Set<string>(), relaunchedGroupIds: new Set<string>() }
    : await scanQuotaNotices({ deps, rosters, inboxes, terminals: listed.terminals, machineCtx, waitingBackgroundGroupIds, nowMs, nowIso });
  const legacyHealthNotices = skipLegacy
    ? []
    : collectHealthAndStallNotices({
      deps, rosters, terminals: listed.terminals, machineCtx, slots: slotsDoc.value?.scopes ?? [],
      handledQuotaGroupIds: quotaScan.handledQuotaGroupIds, relaunchedGroupIds: quotaScan.relaunchedGroupIds,
      waitingBackgroundGroupIds, nowMs, nowIso,
    });
  const notices: SupervisorNotice[] = [
    ...reports.notices,
    ...quotaScan.notices,
    ...legacyHealthNotices,
    ...(options.includeMainAhead ? await scanMainAheadNotices(deps, nowIso) : []),
  ];
  return { notices, terminals: listed.terminals, rosters, heldKeys: reports.heldKeys, machineCtx };
}

/**
 * 巡检顺带的兜底清理：收漏掉的工作目录与已退出成员的临时目录、关写完结论的旁活终端。
 * 用严格机器视图（不在本轮快照里的机器一律当不可达），任何一步出错只记日志，不影响本轮通知。
 */
async function runMaintenanceSweeps(deps: SupervisorScanDeps, snap: ScanSnapshot): Promise<void> {
  const machineCtx = buildStrictMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: snap.listed.machines, nowIso: snap.nowIso });
  try {
    await retryPendingLeadAndBaseStops(
      { herdrClient: deps.herdrClient, logger: deps.logger },
      machineCtx,
      {
        listTerminals: async () => (await deps.herdrClient.listTerminals(true)).terminals,
        readRosters: () => readAllWorkGroupRosters(deps.herdrClient, deps.logger),
        stop: (address) => stopMemberTerminal(deps.herdrDispatch, address),
      },
    );
    await runGcSweep(
      {
        herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch, boardService: deps.boardService, store: deps.store,
        ...(deps.authService !== undefined ? { authService: deps.authService } : {}), logger: deps.logger, nowIso: snap.nowIso,
        ...(deps.sessionLocator !== undefined ? { sessionLocator: deps.sessionLocator } : {}),
        ...(deps.desktopRegistryPath !== undefined ? { desktopRegistryPath: deps.desktopRegistryPath } : {}),
        ...(deps.activeSpawningAgentIds !== undefined ? { activeSpawningAgentIds: deps.activeSpawningAgentIds } : {}),
      },
      { rosters: snap.rosters, terminals: snap.listed.terminals, machineCtx, worktrees: true, gate: deps.gcGate },
    );
    await closeFinishedSideTerminals(deps, snap.listed.terminals, machineCtx);
  } catch (err: unknown) {
    deps.logger.warn("supervisor_maintenance_sweep_failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function runSupervisorScan(deps: SupervisorScanDeps, options: { readonly includeMainAhead: boolean }): Promise<SupervisorScanOutput> {
  const nowDate = deps.now();
  const rosters = await readAllWorkGroupRosters(deps.herdrClient, deps.logger);
  // 先读组文档、后列终端：任何已登记的成员，其终端在这份列表里要么还在、要么确已退出。
  const listed = await deps.herdrClient.listTerminals(true);
  const snap: ScanSnapshot = { rosters, listed, nowMs: nowDate.getTime(), nowIso: nowDate.toISOString() };
  const output = await collectScanNotices(deps, options, snap);
  await runMaintenanceSweeps(deps, snap);
  return output;
}

async function pushSingleNoticeToLiaisons(params: {
  readonly notice: SupervisorNotice;
  readonly liveLiaisons: readonly HerdrTerminal[];
  readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: ServerLogger;
}): Promise<boolean> {
  const scope = params.notice.groupId !== undefined ? ` [${params.notice.groupId}]` : "";
  const entryId = params.notice.meta?.["entryId"];
  const tag = typeof entryId === "string" && params.notice.meta?.["reportKind"] === "decide" ? tagEntryToAnswer({ id: entryId, kind: "decide" }) : "";
  const text = `[orca:supervisor] ${params.notice.kind}${scope}: ${params.notice.summary}${tag}`;
  let delivered = false;
  for (const liaison of params.liveLiaisons) {
    try {
      await params.herdrDispatch.sendToTerminal({ terminal: liaison.address, text });
      delivered = true;
    } catch (err: unknown) {
      params.logger.warn("supervisor_liaison_push_failed", {
        terminal: liaison.address,
        dedupeKey: params.notice.dedupeKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return delivered;
}

export async function pushNoticesToLiveLiaisons(params: {
  readonly notices: readonly SupervisorNotice[];
  readonly terminals: readonly HerdrTerminal[];
  readonly liaisonPushedKeys: Set<string>;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: ServerLogger;
}): Promise<void> {
  if (params.notices.length === 0) return;
  const liveLiaisons = params.terminals.filter(
    (t) => t.state === "live" && t.labels["orca.role"] === LIAISON_ROLE_ID,
  );
  if (liveLiaisons.length === 0) return;
  for (const notice of params.notices) {
    if (params.liaisonPushedKeys.has(notice.dedupeKey)) continue;
    const delivered = await pushSingleNoticeToLiaisons({
      notice,
      liveLiaisons,
      herdrDispatch: params.herdrDispatch,
      logger: params.logger,
    });
    if (delivered) params.liaisonPushedKeys.add(notice.dedupeKey);
  }
}
