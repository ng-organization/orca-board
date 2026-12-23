import {
  ReportWorkGroupInputSchema,
  WorkGroupInboxDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type Identity,
  type ReportWorkGroupInput,
  type WorkGroupInboxDoc,
} from "@orca-board/contract";
import { z } from "zod";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { checkGroupAccess } from "./work-group-access.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import {
  advanceDeliveredSeqCas, deliverInLane, findReportEntry, readReportEntry,
  type DeliverReportOutcome, type DeliverReportParams, type ReportTarget,
} from "./work-group-inbox.ts";
import { notifyInboxChanged } from "./work-group-inbox-changes.ts";
import { runInReportLane } from "./work-group-report-lane.ts";

export type RefusedReportRef = Pick<ReportWorkGroupInput, "groupId" | "from" | "seq">;

const RefusedReportRefSchema = z.object({
  groupId: ReportWorkGroupInputSchema.shape.groupId,
  from: ReportWorkGroupInputSchema.shape.from,
  seq: ReportWorkGroupInputSchema.shape.seq,
});

/** 字段不齐的上报里，认得出是哪个组、谁、第几号，来的又是本组凭证，才能撤它的占位；否则返回 null。 */
export function resolveRefusedReportRef(identity: Identity, rawInput: unknown): RefusedReportRef | null {
  const parsed = RefusedReportRefSchema.safeParse(rawInput);
  if (!parsed.success || checkGroupAccess(identity, parsed.data.groupId, "workGroups.report") !== null) return null;
  return parsed.data;
}

function wearsReportLabel(target: ReportTarget, terminals: readonly HerdrTerminal[]): boolean {
  return terminals.some(
    (t) =>
      t.address === target.resolvedMember.address &&
      t.labels["group"] === target.groupId &&
      t.labels["orca.report.seq"] === String(target.seq),
  );
}

async function removePlaceholder(target: ReportTarget): Promise<void> {
  const roster = await readDocOrNull(target.herdrClient, workGroupRosterDocName(target.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
  const removed = await casUpdateDoc<WorkGroupInboxDoc, boolean>({
    herdrClient: target.herdrClient,
    herdrDispatch: target.herdrDispatch,
    docName: workGroupInboxDocName(target.groupId),
    parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => {
      const entry = findReportEntry(current?.entries ?? [], target);
      if (current === null || entry?.recoveredFromLabel !== true) return { nextDoc: current, shouldWrite: false, result: false };
      return { nextDoc: { ...current, entries: current.entries.filter((item) => item !== entry) }, shouldWrite: true, result: true };
    },
  });
  if (removed) notifyInboxChanged(target.herdrClient, { projectId: roster.value?.projectId ?? null, groupId: target.groupId });
}

async function withdrawInLane(target: ReportTarget, terminals: readonly HerdrTerminal[]): Promise<void> {
  const recorded = await readReportEntry(target);
  if (recorded === undefined ? !wearsReportLabel(target, terminals) : recorded.recoveredFromLabel !== true) return;
  await advanceDeliveredSeqCas(target, false);
  if (recorded !== undefined) await removePlaceholder(target);
}

/**
 * 正式的那条被拒后撤掉占位。先把序号推到这一次再撤：序号到了而收件箱里没有这一条，就是被拒过，
 * 同一个标签再被看到（重连、重启、还在等叫醒的那份）都不会补回来，也不叫醒。
 * 没贴过这个标签、也没有占位的，两份文档原样不动；已经收下的正式那条不动。
 */
export function withdrawRefusedReport(target: ReportTarget, terminals: readonly HerdrTerminal[]): Promise<void> {
  return runInReportLane(target, () => withdrawInLane(target, terminals));
}

/** 正式的上报：判了拒收就在同一次排队里撤掉占位，到点的叫醒插不进中间。 */
export function deliverOrWithdrawReport(params: DeliverReportParams, terminals: readonly HerdrTerminal[]): Promise<DeliverReportOutcome> {
  return runInReportLane(params, async () => {
    const outcome = await deliverInLane(params);
    if (!outcome.ok && outcome.code === "INVALID_INPUT") await withdrawInLane(params, terminals);
    return outcome;
  });
}
