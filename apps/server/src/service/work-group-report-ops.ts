import {
  WorkGroupInboxDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type ReportWorkGroupInput,
  type ReportWorkGroupOutput,
  type WaitWorkGroupInput,
  type WaitWorkGroupOutput,
  type WorkGroupDocGroupId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { isReportFromGroupMember, type WorkGroupResult } from "./work-group-access.ts";
import { DocBackendUnavailableError, readDocOrNull } from "./work-group-doc-cas.ts";
import { deliverWorkGroupReport, findMemberRoleFromTerminals, summarizeReportPayload } from "./work-group-inbox.ts";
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

export async function runReportWorkGroupOp(
  deps: ReportAndWaitDeps,
  input: ReportWorkGroupInput,
): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
  const [rosterDoc, listed] = await Promise.all([
    readDocOrNull(deps.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    deps.herdrClient.listTerminals(true),
  ]);
  if (rosterDoc.value === null) return { ok: false, code: "INVALID_INPUT", field: "groupId" };
  const machineCtx = buildMachineLookupFromViews({ ...deps.ctx, machines: listed.machines });
  const resolvedMember = resolveTerminalRef(input.from, machineCtx);
  if (!isReportFromGroupMember(rosterDoc.value, resolvedMember, listed.terminals, machineCtx)) {
    return { ok: false, code: "INVALID_INPUT", field: "from" };
  }
  const compact = summarizeReportPayload(input.report);
  const outcome = await deliverWorkGroupReport({
    herdrClient: deps.herdrClient,
    herdrDispatch: deps.herdrDispatch,
    groupId: input.groupId,
    fromRef: input.from,
    resolvedMember,
    role: findMemberRoleFromTerminals(listed.terminals, resolvedMember),
    seq: input.seq,
    kind: compact.kind,
    summary: compact.summary,
    links: compact.links,
    recoveredFromLabel: false,
    nowIso: deps.ctx.nowIso,
    machineCtx,
    ...(input.report.kind === "done" && input.report.issueNumber !== undefined
      ? { reportIssueNumber: input.report.issueNumber }
      : {}),
    listedTerminals: listed.terminals,
    onReportAdvanced: deps.notifyWaiters,
  });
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
        ...(outcome.queueAdvanced !== undefined ? { queueAdvanced: outcome.queueAdvanced } : {}),
      },
    };
  }
  if (outcome.code === "BACKEND_UNAVAILABLE") {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: outcome.message };
  }
  return outcome.code === "INVALID_INPUT"
    ? { ok: false, code: "INVALID_INPUT", field: outcome.field, message: outcome.message }
    : { ok: false, code: "INVALID_INPUT", field: "groupId" };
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
