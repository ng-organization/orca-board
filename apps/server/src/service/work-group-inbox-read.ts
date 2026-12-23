import {
  WorkGroupInboxDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type WorkGroupInboxDoc,
  type WorkGroupInboxEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { isLeadTold, pruneInboxDoc, type ReportTarget } from "./work-group-inbox.ts";
import { MERGE_INBOX_FROM } from "./work-group-merge-doc.ts";
import { matchesPendingQueueAdvance } from "./work-group-queue.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

/** 对方已经收到的一条：送出去时收件箱里那条的编号、总结，送的是不是占位。 */
export interface DeliveredReport {
  readonly id: string;
  readonly summary: string;
  readonly placeholder: boolean;
}

export type MarkReportsReadParams = Pick<ReportTarget, "herdrClient" | "herdrDispatch" | "groupId" | "machineCtx"> & {
  readonly delivered: readonly DeliveredReport[];
};

/** 占位和正式那句编号相同：送出去以后收件箱里可能已经换成正式那句，要连总结一起对上才是同一条。 */
function isSameFormalEntry(entry: WorkGroupInboxEntry, sent: DeliveredReport): boolean {
  return entry.recoveredFromLabel !== true && !sent.placeholder && entry.id === sent.id && entry.summary === sent.summary;
}

/** 负责人已经叫到，换单也收尾了。合入消息没有已送达序号，也没人会重发，送到就算办完。 */
function isReportFinished(roster: WorkGroupRosterDoc, entry: WorkGroupInboxEntry, machineCtx: MachineLookupContext): boolean {
  if (entry.from === MERGE_INBOX_FROM) return true;
  if (matchesPendingQueueAdvance(roster.pendingQueueAdvance, resolveTerminalRef(entry.from, machineCtx), entry.seq, machineCtx)) return false;
  return isLeadTold(roster, entry, machineCtx);
}

/**
 * 把一个组里对方已经收到、又已经办完的上报标成已读，顺手清掉旧的已读条目；一批只写一次。
 * 返回送到了但还没办完的，调用的人留着下一轮再标。已读的、已经不在的、送出去的是占位或已被换掉的那句都不返回：再标也标不上。
 * 组文档在收件箱之前读：办完了就不会变回没办完，读到旧的只会晚一轮标，不会标早。
 */
export async function markReportsRead(params: MarkReportsReadParams): Promise<readonly DeliveredReport[]> {
  const { herdrClient, herdrDispatch, groupId, machineCtx, delivered } = params;
  if (delivered.every((sent) => sent.placeholder)) return [];
  const { value: roster } = await readDocOrNull(herdrClient, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
  if (roster === null) return [];
  return casUpdateDoc<WorkGroupInboxDoc, readonly DeliveredReport[]>({
    herdrClient, herdrDispatch, docName: workGroupInboxDocName(groupId), parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: [] };
      const unfinished: DeliveredReport[] = [];
      const finished = new Set<WorkGroupInboxEntry>();
      for (const entry of current.entries) {
        const sent = entry.read ? undefined : delivered.find((item) => isSameFormalEntry(entry, item));
        if (sent === undefined) continue;
        if (isReportFinished(roster, entry, machineCtx)) finished.add(entry);
        else unfinished.push(sent);
      }
      const entries = current.entries.map((entry) => (finished.has(entry) ? { ...entry, read: true } : entry));
      return { nextDoc: pruneInboxDoc({ ...current, entries }), shouldWrite: finished.size > 0, result: unfinished };
    },
  });
}
