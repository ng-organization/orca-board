import {
  WORK_GROUP_COMPLETED_ISSUES_MAX,
  WORK_GROUP_ISSUE_QUEUE_MAX,
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type SetWorkGroupQueueInput,
  type SetWorkGroupQueueOutput,
  type WorkGroupPendingQueueAdvance,
  type WorkGroupQueueAdvanced,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { WorkGroupResult } from "./work-group-access.ts";
import { DocBackendUnavailableError, casUpdateDoc } from "./work-group-doc-cas.ts";
import { notifyInboxChanged } from "./work-group-inbox-changes.ts";
import {
  buildMachineLookupFromViews,
  resolveTerminalRef,
  sameTerminalRef,
  type MachineLookupContext,
  type ResolvedTerminalRef,
} from "./work-group-terminal-address.ts";

export interface SetWorkGroupQueueContext {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: StoragePort;
  readonly nowIso: string;
}

const SUMMARY_ISSUE_PATTERN = /(?<![\w/])#([1-9]\d*)(?!\d)/gu;
const NAME_ISSUE_TAG_PATTERN = /#\d+(?!\d)/u;
const MAX_LEAD_NAME_LENGTH = 200;

export type StartIssueQueueOutcome =
  | { readonly ok: true; readonly issueQueue: readonly number[] }
  | { readonly ok: false; readonly message: string };

export function normalizeStartIssueQueue(issueNumber: number, rawQueue?: readonly number[]): StartIssueQueueOutcome {
  if (rawQueue === undefined || rawQueue.length === 0) return { ok: true, issueQueue: [] };
  if (new Set(rawQueue).size !== rawQueue.length) return { ok: false, message: "issueQueue must not contain duplicate issue numbers." };
  if (rawQueue[0] === issueNumber) return { ok: true, issueQueue: [...rawQueue] };
  if (!rawQueue.includes(issueNumber)) {
    const combined = [issueNumber, ...rawQueue];
    if (combined.length > WORK_GROUP_ISSUE_QUEUE_MAX) {
      return {
        ok: false,
        message: `issueQueue exceeds maximum length of ${String(WORK_GROUP_ISSUE_QUEUE_MAX)} once issueNumber #${String(issueNumber)} is prepended.`,
      };
    }
    return { ok: true, issueQueue: combined };
  }
  return { ok: false, message: `issueQueue must start with issueNumber #${String(issueNumber)} when included.` };
}

export function formatLeadNameForIssue(existingName: string | undefined, nextIssue: number): string {
  const tag = `#${String(nextIssue)}`;
  const trimmed = existingName?.trim() ?? "";
  if (trimmed.length === 0) return `lead ${tag}`;
  if (NAME_ISSUE_TAG_PATTERN.test(trimmed)) return trimmed.replace(NAME_ISSUE_TAG_PATTERN, tag).slice(0, MAX_LEAD_NAME_LENGTH);
  const suffix = ` ${tag}`;
  return `${trimmed.slice(0, Math.max(0, MAX_LEAD_NAME_LENGTH - suffix.length))}${suffix}`;
}

export async function updateLeadIssueLabels(params: {
  readonly herdrClient: HerdrClientPort;
  readonly terminals: readonly HerdrTerminal[];
  readonly leadTerminalId: string;
  readonly nextIssue: number;
  readonly machineCtx: MachineLookupContext;
}): Promise<string | undefined> {
  if (params.herdrClient.setTerminalLabels === undefined) {
    throw new DocBackendUnavailableError("herdrClient.setTerminalLabels is not configured");
  }
  const leadAddress = resolveTerminalRef(params.leadTerminalId, params.machineCtx).address;
  const leadTerminal = params.terminals.find((t) => t.address === leadAddress);
  const labels: Record<string, string> = { "orca.ticket": String(params.nextIssue) };
  let leadName: string | undefined;
  if (leadTerminal !== undefined) {
    leadName = formatLeadNameForIssue(leadTerminal.labels["orca.name"], params.nextIssue);
    labels["orca.name"] = leadName;
  }
  await params.herdrClient.setTerminalLabels({ terminal: leadAddress, labels });
  return leadName;
}

export type SummaryIssueExtraction =
  | { readonly kind: "ok"; readonly issueNumber: number }
  | { readonly kind: "missing" }
  | { readonly kind: "ambiguous"; readonly issues: readonly number[] };

export function extractUniqueIssueNumberFromSummary(summary: string): SummaryIssueExtraction {
  const unique = new Set<number>();
  for (const match of summary.matchAll(SUMMARY_ISSUE_PATTERN)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const num = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(num) && num >= 1) unique.add(num);
  }
  const issues = [...unique];
  if (issues.length === 0) return { kind: "missing" };
  if (issues.length === 1 && issues[0] !== undefined) return { kind: "ok", issueNumber: issues[0] };
  return { kind: "ambiguous", issues };
}

export type DoneIssueValidation =
  | { readonly ok: true; readonly advanceFromIssue?: number }
  | { readonly ok: false; readonly message: string };

function validateSummaryAgainstHead(summary: string, head: number): DoneIssueValidation {
  const found = extractUniqueIssueNumberFromSummary(summary);
  if (found.kind === "missing") {
    return { ok: false, message: `Done report for queued work group must identify current issue #${String(head)} via issueNumber or a single #<number> in summary.` };
  }
  if (found.kind === "ambiguous") {
    const list = found.issues.map((n) => `#${String(n)}`).join(", ");
    return { ok: false, message: `Done report summary mentions multiple issues (${list}); specify current issue #${String(head)} explicitly.` };
  }
  return found.issueNumber === head
    ? { ok: true, advanceFromIssue: head }
    : { ok: false, message: `Done report references #${String(found.issueNumber)}, which does not match current queue head #${String(head)}.` };
}

/** 组员带的单号跟这一组有没有关系：组里在办、在排、已做完的，登记给成员的小单，或上报终端自己 `orca.ticket` 标签上的那张。 */
function isIssueOfGroupMember(roster: WorkGroupRosterDoc, issueNumber: number, reporterTicket: string | undefined): boolean {
  const memberRecords = [...roster.worktrees, ...roster.pendingCleanupDirs, ...roster.scratchDirs, ...roster.isolatedSessions];
  return (
    issueNumber === roster.issueNumber ||
    roster.issueQueue.includes(issueNumber) ||
    roster.completedIssues.includes(issueNumber) ||
    memberRecords.some((record) => record.issueNumber === issueNumber) ||
    reporterTicket === String(issueNumber)
  );
}

/** 只有负责人报的「做完」会换单（`advanceFromIssue`）；组员带的单号只核对跟这一组有没有关系，从不换单。 */
export function validateDoneIssueForRoster(
  roster: WorkGroupRosterDoc,
  isFromLead: boolean,
  summary: string,
  explicitIssueNumber?: number,
  reporterTicket?: string,
): DoneIssueValidation {
  const head = roster.issueQueue[0];
  if (!isFromLead) {
    if (explicitIssueNumber === undefined || isIssueOfGroupMember(roster, explicitIssueNumber, reporterTicket)) return { ok: true };
    return {
      ok: false,
      message: `Report issueNumber #${String(explicitIssueNumber)} is not related to this group (current group issue #${String(head ?? roster.issueNumber)}) and is not the reporter's own ticket.`,
    };
  }
  if (head !== undefined) {
    if (explicitIssueNumber === undefined) return validateSummaryAgainstHead(summary, head);
    return explicitIssueNumber === head
      ? { ok: true, advanceFromIssue: head }
      : { ok: false, message: `Report issueNumber #${String(explicitIssueNumber)} does not match current queue head #${String(head)}.` };
  }
  if (explicitIssueNumber !== undefined && explicitIssueNumber !== roster.issueNumber) {
    return { ok: false, message: `Report issueNumber #${String(explicitIssueNumber)} does not match current group issue #${String(roster.issueNumber)}.` };
  }
  return { ok: true };
}

export function appendCompletedIssue(completedIssues: readonly number[], completedIssue: number): number[] {
  const next = completedIssues.includes(completedIssue) ? [...completedIssues] : [...completedIssues, completedIssue];
  return next.length > WORK_GROUP_COMPLETED_ISSUES_MAX ? next.slice(-WORK_GROUP_COMPLETED_ISSUES_MAX) : next;
}

export function formatQueueAdvanceWakeText(params: {
  readonly baseText: string;
  readonly completedIssue: number;
  readonly nextIssue: number;
  readonly remainingIssues: readonly number[];
}): string {
  const remaining = params.remainingIssues.map((issue) => `#${String(issue)}`).join(", ");
  return `${params.baseText}\nIssue #${String(params.completedIssue)} completed. Remaining queue: ${remaining}. Please continue with #${String(params.nextIssue)}.`;
}

export function formatQueueMismatchMessage(expectedHead: number, actualHead: number | null): string {
  const headDesc = actualHead !== null ? ` #${String(actualHead)}` : " (queue is empty)";
  return `Report issue #${String(expectedHead)} no longer matches current queue head${headDesc}.`;
}

export function matchesPendingQueueAdvance(
  pending: WorkGroupPendingQueueAdvance | undefined,
  resolvedMember: ResolvedTerminalRef,
  seq: number,
  machineCtx: MachineLookupContext,
): pending is WorkGroupPendingQueueAdvance {
  return (
    pending !== undefined &&
    pending.seq === seq &&
    (sameTerminalRef(pending.from, resolvedMember.terminalId, machineCtx) ||
      sameTerminalRef(pending.from, resolvedMember.address, machineCtx))
  );
}

export function dequeueIssueFromRoster(
  current: WorkGroupRosterDoc,
  expectedQueueHead: number,
):
  | { readonly ok: false; readonly actualHead: number | null }
  | { readonly ok: true; readonly issueNumber: number; readonly issueQueue: number[]; readonly completedIssues: number[]; readonly queueAdvanced: WorkGroupQueueAdvanced } {
  if (current.issueQueue.length === 0 || current.issueQueue[0] !== expectedQueueHead) {
    return { ok: false, actualHead: current.issueQueue[0] ?? null };
  }
  const issueQueue = current.issueQueue.slice(1);
  const completedIssues = appendCompletedIssue(current.completedIssues, expectedQueueHead);
  const nextIssue = issueQueue[0] ?? null;
  return {
    ok: true,
    issueNumber: nextIssue ?? current.issueNumber,
    issueQueue,
    completedIssues,
    queueAdvanced: { completedIssue: expectedQueueHead, nextIssue, remainingIssues: issueQueue },
  };
}

export function omitPendingQueueAdvance(roster: WorkGroupRosterDoc): WorkGroupRosterDoc {
  const copy: WorkGroupRosterDoc = { ...roster };
  delete copy.pendingQueueAdvance;
  return copy;
}

export async function wakeLeadForReport(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly leadRef: string;
  readonly baseText: string;
  readonly machineCtx: MachineLookupContext;
  readonly listedTerminals?: readonly HerdrTerminal[];
  readonly queueAdvanced?: WorkGroupQueueAdvanced;
  readonly onNotify?: () => void;
}): Promise<WorkGroupQueueAdvanced | undefined> {
  let finalAdvanced = params.queueAdvanced;
  if (finalAdvanced !== undefined && finalAdvanced.nextIssue !== null) {
    const terminals = params.listedTerminals ?? (await params.herdrClient.listTerminals(true)).terminals;
    const leadName = await updateLeadIssueLabels({
      herdrClient: params.herdrClient,
      terminals,
      leadTerminalId: params.leadRef,
      nextIssue: finalAdvanced.nextIssue,
      machineCtx: params.machineCtx,
    });
    finalAdvanced = leadName !== undefined ? { ...finalAdvanced, leadName } : finalAdvanced;
  }
  params.onNotify?.();
  const leadAddress = resolveTerminalRef(params.leadRef, params.machineCtx).address;
  const text =
    finalAdvanced !== undefined && finalAdvanced.nextIssue !== null
      ? formatQueueAdvanceWakeText({
          baseText: params.baseText,
          completedIssue: finalAdvanced.completedIssue,
          nextIssue: finalAdvanced.nextIssue,
          remainingIssues: finalAdvanced.remainingIssues,
        })
      : params.baseText;
  await params.herdrDispatch.sendToTerminal({ terminal: leadAddress, text });
  return finalAdvanced;
}

export async function setWorkGroupQueueInDocs(
  ctx: SetWorkGroupQueueContext,
  input: SetWorkGroupQueueInput,
): Promise<WorkGroupResult<SetWorkGroupQueueOutput>> {
  const headIssue = input.issues[0];
  if (headIssue === undefined) return { ok: false, code: "INVALID_INPUT", field: "issues", message: "issues must not be empty." };
  if (ctx.herdrClient.setTerminalLabels === undefined) {
    throw new DocBackendUnavailableError("herdrClient.setTerminalLabels is not configured");
  }
  const listed = await ctx.herdrClient.listTerminals(true);
  const machineCtx = buildMachineLookupFromViews({
    boardService: ctx.boardService,
    store: ctx.store,
    machines: listed.machines,
    nowIso: ctx.nowIso,
  });
  const updated = await casUpdateDoc<WorkGroupRosterDoc, WorkGroupRosterDoc | null>({
    herdrClient: ctx.herdrClient,
    herdrDispatch: ctx.herdrDispatch,
    docName: workGroupRosterDocName(input.groupId),
    parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: null };
      const nextDoc: WorkGroupRosterDoc = {
        ...current,
        issueNumber: headIssue,
        issueQueue: [...input.issues],
      };
      return { nextDoc, shouldWrite: true, result: nextDoc };
    },
  });
  if (updated === null) return { ok: false, code: "INVALID_INPUT", field: "groupId" };
  const leadName = await updateLeadIssueLabels({
    herdrClient: ctx.herdrClient,
    terminals: listed.terminals,
    leadTerminalId: updated.leadTerminalId,
    nextIssue: headIssue,
    machineCtx,
  });
  notifyInboxChanged(ctx.herdrClient, { projectId: updated.projectId, groupId: input.groupId });
  return {
    ok: true,
    output: {
      groupId: input.groupId,
      issueNumber: updated.issueNumber,
      issueQueue: updated.issueQueue,
      completedIssues: updated.completedIssues,
      ...(leadName !== undefined ? { leadName } : {}),
    },
  };
}
