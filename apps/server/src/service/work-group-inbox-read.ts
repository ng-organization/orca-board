import {
  WORK_GROUP_INBOX_READ_RETENTION,
  WorkGroupInboxDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type SupervisorNotice,
  type WorkGroupDocGroupId,
  type WorkGroupInboxDoc,
  type WorkGroupInboxEntry,
  type WorkGroupMemberRecord,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { isAwaitingAnswer } from "./work-group-asks.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { matchesPendingQueueAdvance } from "./work-group-queue.ts";
import { normalizeLeadRef } from "./work-group-supervisor-quota.ts";
import {
  buildMachineLookupFromViews, resolveTerminalRef, sameTerminalRef, type MachineLookupContext, type ResolvedTerminalRef,
} from "./work-group-terminal-address.ts";

/** 合入消息是后台自己写进收件箱的，不是哪个组员报的。 */
export const MERGE_INBOX_FROM = "orca:merge";

/** 清理时要看花名册的这几样。 */
type PruneRoster = Pick<WorkGroupRosterDoc, "leadTerminalId" | "issueQueue" | "pendingQueueAdvance">;

/** 跟 board-activity-tracker.ts 的 hasUnfinishedQueue 同一个条件：单没做完时，看板不看收件箱里的「做完」。 */
function hasUnfinishedQueue(roster: PruneRoster): boolean {
  return roster.issueQueue.length > 0 || roster.pendingQueueAdvance !== undefined;
}

/** 看板凭这样一条认整组做完，条件跟 board-activity-tracker.ts 对齐；占位不算。 */
function isGroupDoneEntry(entry: WorkGroupInboxEntry, leadTerminalId: string | undefined): boolean {
  if (entry.kind !== "done" || entry.recoveredFromLabel === true) return false;
  if (entry.from === MERGE_INBOX_FROM || entry.role === "lead" || entry.role === "group_lead") return true;
  return leadTerminalId !== undefined && normalizeLeadRef(entry.from) === normalizeLeadRef(leadTerminalId);
}

/** 已读的只留最近几条。没答的「要你定」读没读过都不清，也不占名额；`keep` 那条不清，但占一条的数，由别的已读顶上。 */
export function pruneInboxEntries(entries: readonly WorkGroupInboxEntry[], keep?: WorkGroupInboxEntry): WorkGroupInboxEntry[] {
  const isPrunable = (entry: WorkGroupInboxEntry): boolean =>
    entry.read && !isAwaitingAnswer(entry) && entry.pending === undefined;
  const totalRead = entries.reduce((count, entry) => (isPrunable(entry) ? count + 1 : count), 0);
  let dropRemainingRead = Math.max(0, totalRead - WORK_GROUP_INBOX_READ_RETENTION);
  const retained: WorkGroupInboxEntry[] = [];
  for (const entry of entries) {
    if (isPrunable(entry) && entry !== keep && dropRemainingRead > 0) { dropRemainingRead -= 1; continue; }
    retained.push(entry);
  }
  return retained;
}

/**
 * 清掉旧的已读条目，文档里别的字段原样带着。工作组收件箱凡是要清的都走这里：清掉以后要另记什么，只在这一处加。
 * 组里没有没做完的单时，最近一条「整组做完」留着；拿不到花名册就保守地留着，这时负责人只按角色认。
 * 清掉的上报记下号，再重发时认得出是办过的，不是被拒过的。
 */
export function pruneInboxDoc(doc: WorkGroupInboxDoc, roster: PruneRoster | null): WorkGroupInboxDoc {
  const isQueueOpen = roster !== null && hasUnfinishedQueue(roster);
  const keep = isQueueOpen ? undefined : doc.entries.findLast((entry) => isGroupDoneEntry(entry, roster?.leadTerminalId));
  const entries = pruneInboxEntries(doc.entries, keep);
  const kept = new Set(entries);
  const clearedSeqs = { ...doc.clearedSeqs };
  // 后台自己写的那几种不会重发，不记。
  for (const entry of doc.entries.filter((item) => !kept.has(item) && !item.from.startsWith("orca:"))) {
    const reporter = reporterOf(entry.id);
    clearedSeqs[reporter] = Math.max(clearedSeqs[reporter] ?? 0, entry.seq);
  }
  return { ...doc, entries, ...(Object.keys(clearedSeqs).length > 0 ? { clearedSeqs } : {}) };
}

/** 上报条目的编号是「报的那个终端#第几号」。 */
function reporterOf(entryId: string): string {
  return entryId.slice(0, entryId.lastIndexOf("#"));
}

/** 这一号的条目办完以后被清掉过。 */
export function wasCleared(doc: WorkGroupInboxDoc | null, entryId: string, seq: number): boolean {
  return (doc?.clearedSeqs?.[reporterOf(entryId)] ?? 0) >= seq;
}

export function isMemberRef(member: WorkGroupMemberRecord, ref: ResolvedTerminalRef, machineCtx: MachineLookupContext): boolean {
  return sameTerminalRef(member.terminalId, ref.terminalId, machineCtx) || sameTerminalRef(member.address, ref.address, machineCtx);
}

/** 这一号已经跟负责人说过了：报的那个人，已送达序号到了这一号。 */
export function isLeadTold(roster: WorkGroupRosterDoc, report: Pick<WorkGroupInboxEntry, "from" | "seq">, machineCtx: MachineLookupContext): boolean {
  const from = resolveTerminalRef(report.from, machineCtx);
  return roster.members.some((m) => m.deliveredReportSeq >= report.seq && isMemberRef(m, from, machineCtx));
}

/** 对方已经收到的一条：送出去时收件箱里那条的编号、总结，送的是不是占位。 */
export interface DeliveredReport {
  readonly id: string;
  readonly summary: string;
  readonly placeholder: boolean;
}

interface MarkReportsReadParams {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly machineCtx: MachineLookupContext;
  readonly delivered: readonly DeliveredReport[];
}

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
      return { nextDoc: pruneInboxDoc({ ...current, entries }, roster), shouldWrite: finished.size > 0, result: unfinished };
    },
  });
}

interface ReportMarkDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly logger: ServerLogger;
  readonly now: () => Date;
}

interface PendingMark {
  readonly groupId: WorkGroupDocGroupId;
  readonly report: DeliveredReport;
}

/**
 * 巡检送到了哪些上报：记着，办完了就标已读；还没办完的留到下一轮。只记在内存里，没标上的重启后会再报一次。
 * 标已读写失败只记日志，不往外抛。
 */
export class DeliveredReportMarks {
  private readonly pending = new Map<string, PendingMark>();
  private readonly deps: ReportMarkDeps;
  private flushing: Promise<void> = Promise.resolve();

  constructor(deps: ReportMarkDeps) {
    this.deps = deps;
  }

  /** 这几条提醒对方已经收到。 */
  delivered(notices: readonly SupervisorNotice[]): void {
    for (const notice of notices) {
      const id = notice.meta?.["entryId"];
      if (notice.kind !== "report" || notice.groupId === undefined || typeof id !== "string") continue;
      const report = { id, summary: notice.summary, placeholder: notice.dedupeKey.endsWith(":placeholder") };
      this.pending.set(notice.dedupeKey, { groupId: notice.groupId, report });
    }
  }

  /** 从待发的提醒里取走要交给等待方的那些，取走就算对方收到了。 */
  take(waiting: Map<string, SupervisorNotice>, matches: (notice: SupervisorNotice) => boolean): SupervisorNotice[] {
    const taken: SupervisorNotice[] = [];
    for (const [key, notice] of waiting) {
      if (!matches(notice)) continue;
      taken.push(notice);
      waiting.delete(key);
    }
    this.delivered(taken);
    // 不让等待方等写盘：它拿到结果后这边接着标。
    this.flush().catch((err: unknown) => { this.warn(null, err); });
    return taken;
  }

  flush(): Promise<void> {
    this.flushing = this.flushing.then(() => this.flushOnce());
    return this.flushing;
  }

  private async flushOnce(): Promise<void> {
    for (const groupId of new Set([...this.pending.values()].map((mark) => mark.groupId))) await this.flushGroup(groupId);
  }

  private async flushGroup(groupId: WorkGroupDocGroupId): Promise<void> {
    const batch = [...this.pending].filter(([, mark]) => mark.groupId === groupId);
    try {
      const { herdrClient, herdrDispatch, boardService, store, now } = this.deps;
      const machineCtx = buildMachineLookupFromViews({ boardService, store, machines: await herdrClient.listMachines(), nowIso: now().toISOString() });
      const unfinished = await markReportsRead({ herdrClient, herdrDispatch, groupId, machineCtx, delivered: batch.map(([, mark]) => mark.report) });
      for (const [key, mark] of batch) {
        if (!unfinished.includes(mark.report) && this.pending.get(key) === mark) this.pending.delete(key);
      }
    } catch (err: unknown) {
      this.warn(groupId, err);
    }
  }

  private warn(groupId: WorkGroupDocGroupId | null, err: unknown): void {
    this.deps.logger.warn("work_group_mark_reports_read_failed", { groupId, error: err instanceof Error ? err.message : String(err) });
  }
}
