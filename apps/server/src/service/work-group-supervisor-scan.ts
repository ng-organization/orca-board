import {
  LIAISON_ROLE_ID,
  ORCA_SLOTS_DOC_NAME,
  OrcaSlotsDocSchema,
  WorkGroupInboxDocSchema,
  workGroupInboxDocName,
  type MainAheadWatchEntry,
  type OrchestrationLimits,
  type SupervisorNotice,
  type WorkGroupInboxEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { GitRunner } from "../adapters/project-resolver-git.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { checkMainAheadWatches } from "./work-group-main-ahead.ts";
import { readAllWorkGroupRosters } from "./work-group-orphan-cleanup.ts";
import {
  detectDeadOrErroredLeads,
  detectStalledLeads,
} from "./work-group-supervisor-detectors.ts";
import {
  checkAndRelaunchQuotaLead,
  readQuotaOutputOutcome,
  type QuotaReadOutcome,
  type QuotaScanDeps,
} from "./work-group-supervisor-quota-scan.ts";
import { buildMachineLookupFromViews, type MachineLookupContext } from "./work-group-terminal-address.ts";

export interface SupervisorScanDeps extends QuotaScanDeps {
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly limits: OrchestrationLimits;
  readonly mainAheadWatches: readonly MainAheadWatchEntry[];
  readonly seenHeadByWatchId: Map<string, string>;
  readonly runGit?: GitRunner;
  readonly now: () => Date;
}

export interface SupervisorScanOutput {
  readonly notices: readonly SupervisorNotice[];
  readonly terminals: readonly HerdrTerminal[];
  readonly rosters: readonly WorkGroupRosterDoc[];
}

function buildReportNotice(groupId: WorkGroupRosterDoc["groupId"], entry: WorkGroupInboxEntry): SupervisorNotice {
  return {
    kind: "report",
    dedupeKey: `report:${groupId}:${entry.id}`,
    time: entry.time,
    summary: entry.summary,
    groupId,
    terminal: entry.from,
    links: [...entry.links],
    meta: { seq: entry.seq, role: entry.role, reportKind: entry.kind },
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
  rosters: readonly WorkGroupRosterDoc[],
  inboxes: ReadonlyMap<WorkGroupRosterDoc["groupId"], readonly WorkGroupInboxEntry[]>,
): SupervisorNotice[] {
  const notices: SupervisorNotice[] = [];
  for (const roster of rosters) {
    for (const entry of inboxes.get(roster.groupId) ?? []) {
      if (entry.read) continue;
      notices.push(buildReportNotice(roster.groupId, entry));
    }
  }
  return notices;
}

async function scanQuotaNotices(params: {
  readonly deps: SupervisorScanDeps;
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly inboxes: ReadonlyMap<WorkGroupRosterDoc["groupId"], readonly WorkGroupInboxEntry[]>;
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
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
  readonly slots: readonly { readonly scope: string; readonly holders: readonly { readonly holder: string }[] }[];
  readonly handledQuotaGroupIds: ReadonlySet<string>;
  readonly relaunchedGroupIds: ReadonlySet<string>;
  readonly nowMs: number;
  readonly nowIso: string;
}): SupervisorNotice[] {
  const notices: SupervisorNotice[] = [];
  const activeRosters = params.rosters.filter((r) => !params.relaunchedGroupIds.has(r.groupId));
  for (const health of detectDeadOrErroredLeads({
    rosters: activeRosters, terminals: params.terminals, handledQuotaGroupIds: params.handledQuotaGroupIds,
    limits: { newGroupGraceSeconds: params.deps.limits.newGroupGraceSeconds }, nowMs: params.nowMs,
  })) {
    notices.push({ kind: health.kind, dedupeKey: health.dedupeKey, time: params.nowIso, summary: health.summary, groupId: health.groupId, terminal: health.leadRef, links: [] });
  }
  const stallRosters = activeRosters.filter((r) => !params.handledQuotaGroupIds.has(r.groupId));
  for (const stall of detectStalledLeads({
    rosters: stallRosters, terminals: params.terminals, slots: params.slots,
    limits: { stallMinutes: params.deps.limits.stallMinutes }, nowMs: params.nowMs,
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

export async function runSupervisorScan(deps: SupervisorScanDeps, options: { readonly includeMainAhead: boolean }): Promise<SupervisorScanOutput> {
  const nowDate = deps.now();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const rosters = await readAllWorkGroupRosters(deps.herdrClient);
  if (rosters.length === 0) {
    if (!options.includeMainAhead || deps.mainAheadWatches.length === 0) {
      return { notices: [], terminals: [], rosters: [] };
    }
    const mainNotices = await scanMainAheadNotices(deps, nowIso);
    const terminals = mainNotices.length > 0 ? (await deps.herdrClient.listTerminals(true)).terminals : [];
    return { notices: mainNotices, terminals, rosters: [] };
  }
  const [slotsDoc, listed] = await Promise.all([
    readDocOrNull(deps.herdrClient, ORCA_SLOTS_DOC_NAME, (raw) => OrcaSlotsDocSchema.parse(raw)),
    deps.herdrClient.listTerminals(true),
  ]);
  const machineCtx = buildMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso });
  const inboxes = await readGroupInboxes(deps.herdrClient, rosters);
  const quotaScan = await scanQuotaNotices({ deps, rosters, inboxes, terminals: listed.terminals, machineCtx, nowMs, nowIso });
  const notices: SupervisorNotice[] = [
    ...collectReportNotices(rosters, inboxes),
    ...quotaScan.notices,
    ...collectHealthAndStallNotices({
      deps, rosters, terminals: listed.terminals, slots: slotsDoc.value?.scopes ?? [],
      handledQuotaGroupIds: quotaScan.handledQuotaGroupIds, relaunchedGroupIds: quotaScan.relaunchedGroupIds, nowMs, nowIso,
    }),
    ...(options.includeMainAhead ? await scanMainAheadNotices(deps, nowIso) : []),
  ];
  return { notices, terminals: listed.terminals, rosters };
}

async function pushSingleNoticeToLiaisons(params: {
  readonly notice: SupervisorNotice;
  readonly liveLiaisons: readonly HerdrTerminal[];
  readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: ServerLogger;
}): Promise<boolean> {
  const scope = params.notice.groupId !== undefined ? ` [${params.notice.groupId}]` : "";
  const text = `[orca:supervisor] ${params.notice.kind}${scope}: ${params.notice.summary}`;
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
