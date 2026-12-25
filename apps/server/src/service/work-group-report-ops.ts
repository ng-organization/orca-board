import {
  WorkGroupInboxDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type Identity,
  type ReportWorkGroupInput,
  type ReportWorkGroupOutput,
  type WaitWorkGroupInput,
  type WaitWorkGroupOutput,
  type WorkGroupDocGroupId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { isReportFromGroupMember, type WorkGroupResult } from "./work-group-access.ts";
import { DocBackendUnavailableError, readDocOrNull } from "./work-group-doc-cas.ts";
import { findMemberRoleFromTerminals, summarizeReportPayload, type ReportTarget } from "./work-group-inbox.ts";
import { deliverOrWithdrawReport, resolveRefusedReportRef, withdrawRefusedReport, type RefusedReportRef } from "./work-group-report-refusal.ts";
import type { RosterOpContext } from "./work-group-roster-ops.ts";
import { buildMachineLookupFromViews, loadFreshMachineLookup, resolveTerminalRef } from "./work-group-terminal-address.ts";

export interface ReportAndWaitDeps {
  readonly ctx: RosterOpContext;
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly waitListeners: Map<WorkGroupDocGroupId, Set<() => void>>;
  readonly notifyWaiters: (groupId: WorkGroupDocGroupId) => void;
  readonly onQueueAdvanced?: (groupId: WorkGroupDocGroupId, completedIssue: number) => Promise<void>;
}

type ReporterLookup =
  | { readonly ok: true; readonly target: ReportTarget; readonly terminals: readonly HerdrTerminal[] }
  | { readonly ok: false; readonly code: "INVALID_INPUT"; readonly field: "groupId" | "from" };

/** 认出这次上报是组里谁的；组不在、或来的不是组里的人，就停在这里。 */
async function resolveReporter(deps: ReportAndWaitDeps, ref: RefusedReportRef): Promise<ReporterLookup> {
  const [rosterDoc, listed] = await Promise.all([
    readDocOrNull(deps.herdrClient, workGroupRosterDocName(ref.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    deps.herdrClient.listTerminals(true),
  ]);
  if (rosterDoc.value === null) return { ok: false, code: "INVALID_INPUT", field: "groupId" };
  const machineCtx = buildMachineLookupFromViews({ ...deps.ctx, machines: listed.machines });
  const resolvedMember = resolveTerminalRef(ref.from, machineCtx);
  if (!isReportFromGroupMember(rosterDoc.value, resolvedMember, listed.terminals, machineCtx)) {
    return { ok: false, code: "INVALID_INPUT", field: "from" };
  }
  const target: ReportTarget = {
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch, groupId: ref.groupId, resolvedMember,
    role: findMemberRoleFromTerminals(listed.terminals, resolvedMember), seq: ref.seq, machineCtx,
  };
  return { ok: true, target, terminals: listed.terminals };
}

/** 字段不齐、进不了 `runReportWorkGroupOp` 就被退回的上报：用本组凭证、替组里人发的，占位一样要撤。 */
export async function runWithdrawRefusedReportOp(deps: ReportAndWaitDeps, identity: Identity, rawInput: unknown): Promise<WorkGroupResult<undefined>> {
  const ref = resolveRefusedReportRef(identity, rawInput);
  if (ref === null) return { ok: true, output: undefined };
  const reporter = await resolveReporter(deps, ref);
  if (reporter.ok) await withdrawRefusedReport(reporter.target, reporter.terminals);
  return { ok: true, output: undefined };
}

export async function runReportWorkGroupOp(
  deps: ReportAndWaitDeps,
  input: ReportWorkGroupInput,
): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
  const reporter = await resolveReporter(deps, input);
  if (!reporter.ok) return reporter;
  const compact = summarizeReportPayload(input.report);
  const outcome = await deliverOrWithdrawReport({
    ...reporter.target,
    fromRef: input.from,
    kind: compact.kind,
    summary: compact.summary,
    links: compact.links,
    recoveredFromLabel: false,
    nowIso: deps.ctx.nowIso,
    ...(input.report.kind === "done" && input.report.issueNumber !== undefined
      ? { reportIssueNumber: input.report.issueNumber }
      : {}),
    ...(input.report.kind === "decide" ? { decision: input.report } : {}),
    listedTerminals: reporter.terminals,
    onReportAdvanced: deps.notifyWaiters,
    nextIssueConfig: {
      configVersion: deps.ctx.configVersion,
      ...(deps.ctx.pinnedTables !== undefined ? { pinnedTables: deps.ctx.pinnedTables } : {}),
    },
  }, reporter.terminals);
  if (outcome.ok) {
    if (outcome.queueAdvanced !== undefined && deps.onQueueAdvanced !== undefined) {
      await deps.onQueueAdvanced(input.groupId, outcome.queueAdvanced.completedIssue);
    }
    return {
      ok: true,
      output: {
        groupId: input.groupId,
        seq: input.seq,
        deliveredReportSeq: outcome.deliveredReportSeq,
        deduplicated: outcome.deduplicated,
        ...(outcome.entryId !== undefined ? { entryId: outcome.entryId } : {}),
        ...(outcome.queueAdvanced !== undefined ? { queueAdvanced: outcome.queueAdvanced } : {}),
      },
    };
  }
  if (outcome.code === "BACKEND_UNAVAILABLE") {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: outcome.message };
  }
  if (outcome.code === "WORK_GROUP_NOT_FOUND") return { ok: false, code: "INVALID_INPUT", field: "groupId" };
  return { ok: false, code: "INVALID_INPUT", field: outcome.field, message: outcome.message };
}

async function raceTerminalWait(
  deps: ReportAndWaitDeps,
  groupId: WorkGroupDocGroupId,
  leadAddress: string,
  timeoutSeconds: number,
  signal?: AbortSignal,
): Promise<{ readonly ended: boolean; readonly reason: string; readonly terminal: string | null }> {
  if (deps.herdrClient.waitTerminal === undefined) throw new DocBackendUnavailableError("waitTerminal unavailable");
  if (signal?.aborted === true) return { ended: false, reason: "aborted", terminal: null };
  let detach = (): void => undefined;
  const wakeOrAbort = new Promise<{ readonly ended: boolean; readonly reason: string; readonly terminal: string | null }>((resolveWake) => {
    const onReport = (): void => { resolveWake({ ended: false, reason: "report_received", terminal: null }); };
    const onAbort = (): void => { resolveWake({ ended: false, reason: "aborted", terminal: null }); };
    let set = deps.waitListeners.get(groupId);
    if (set === undefined) { set = new Set(); deps.waitListeners.set(groupId, set); }
    set.add(onReport);
    signal?.addEventListener("abort", onAbort, { once: true });
    detach = (): void => { set.delete(onReport); signal?.removeEventListener("abort", onAbort); };
  });
  try {
    const hcWait = deps.herdrClient
      .waitTerminal({ terminal: leadAddress, children: "any", timeout: timeoutSeconds })
      .then((res) => ({ ended: res.ended, reason: res.reason, terminal: res.terminal ?? null }));
    return await Promise.race([hcWait, wakeOrAbort]);
  } finally {
    detach();
  }
}

export async function runWaitWorkGroupOp(
  deps: ReportAndWaitDeps,
  input: WaitWorkGroupInput,
  signal?: AbortSignal,
): Promise<WorkGroupResult<WaitWorkGroupOutput>> {
  if (deps.herdrClient.waitTerminal === undefined) throw new DocBackendUnavailableError("waitTerminal unavailable");
  const [rosterDoc, machineCtx] = await Promise.all([
    readDocOrNull(deps.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    loadFreshMachineLookup(deps.ctx),
  ]);
  if (rosterDoc.value === null) return { ok: false, code: "INVALID_INPUT", field: "groupId" };
  const waitRes = await raceTerminalWait(deps, input.groupId, resolveTerminalRef(rosterDoc.value.leadTerminalId, machineCtx).address, input.timeoutSeconds, signal);
  const inboxDoc = await readDocOrNull(deps.herdrClient, workGroupInboxDocName(input.groupId), (raw) => WorkGroupInboxDocSchema.parse(raw));
  return { ok: true, output: { groupId: input.groupId, ...waitRes, unreadCount: (inboxDoc.value?.entries ?? []).filter((e) => !e.read).length } };
}
