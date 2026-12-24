import { createHash } from "node:crypto";
import {
  WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type WorkGroupDocGroupId, type WorkGroupInboxDoc, type WorkGroupInboxEntry,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { KeptMember } from "./work-group-close-members.ts";
import { describeClosedIssue, describeKeptMember, type ClosedIssue } from "./work-group-close-wording.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { notifyInboxChanged } from "./work-group-inbox-changes.ts";
import { pruneInboxDoc } from "./work-group-inbox-read.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

const REAP_INBOX_FROM = "orca:reap";
const REAP_INBOX_ROLE = "reap";
const MAX_SUMMARY_LENGTH = 2000;

export interface ReapNoticeDeps {
  readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: ServerLogger; readonly nowIso: string;
}

export interface KeptDirectory {
  readonly machineCode: string; readonly path: string;
  /** 登记的分支；验收临时目录没有。同一路径换了登记的分支，算另一件事。 */
  readonly branch?: string;
  /** 哪一样没过。跟目录一起决定写没写过。 */
  readonly kind: string;
  readonly text: string;
}

const noticeId = (...parts: readonly string[]): string => `reap:${createHash("sha256").update(parts.join("\0")).digest("hex")}`;

interface Notice {
  readonly id: string; readonly summary: string;
  /** false 时只记一笔：写成已读、不叫醒。 */
  readonly wake: boolean;
  /** 说不成时日志里多记的字段。 */
  readonly logFields?: Readonly<Record<string, string>>;
}

/** 写进收件箱；已经有同一条就不写。收件箱没了说明组已解散，也不写。返回写没写。 */
function insertNotice(deps: ReapNoticeDeps, groupId: WorkGroupDocGroupId, { id, summary, wake }: Notice): Promise<boolean> {
  return casUpdateDoc<WorkGroupInboxDoc, boolean>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: workGroupInboxDocName(groupId), parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null || current.entries.some((item) => item.id === id)) return { nextDoc: current, shouldWrite: false, result: false };
      const lastSeq = Math.max(0, ...current.entries.filter((item) => item.from === REAP_INBOX_FROM).map((item) => item.seq));
      const entry: WorkGroupInboxEntry = {
        id, seq: lastSeq + 1, time: deps.nowIso, from: REAP_INBOX_FROM, role: REAP_INBOX_ROLE, kind: "stuck", summary: summary.slice(0, MAX_SUMMARY_LENGTH), links: [], read: !wake,
      };
      return { nextDoc: pruneInboxDoc({ ...current, entries: [...current.entries, entry] }, null), shouldWrite: true, result: true };
    },
  });
}

/** 同一个 `id` 只说一次，按收件箱里已有的条目认，后台重启也不重复。说不成只记日志，不影响回收。 */
async function tell(deps: ReapNoticeDeps, groupId: WorkGroupDocGroupId, machineCtx: MachineLookupContext, notice: Notice): Promise<void> {
  try {
    if (!(await insertNotice(deps, groupId, notice))) return;
    const roster = await readDocOrNull(deps.herdrClient, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
    notifyInboxChanged(deps.herdrClient, { projectId: roster.value?.projectId ?? null, groupId });
    if (roster.value === null || !notice.wake) return;
    const text = `[${groupId}] ${notice.summary.slice(0, MAX_SUMMARY_LENGTH)}`;
    await deps.herdrDispatch.sendToTerminal({ terminal: resolveTerminalRef(roster.value.leadTerminalId, machineCtx).address, text });
  } catch (err: unknown) {
    deps.logger.warn("work_group_reap_notice_failed", { groupId, ...notice.logFields, notice: notice.summary, error: err instanceof Error ? err.message : String(err) });
  }
}

/** 没收掉的目录告诉负责人：收件箱写一条，叫醒一次。同一个目录、同一个原因只说一次。 */
export function reportKeptDirectory(
  deps: ReapNoticeDeps, groupId: WorkGroupDocGroupId, machineCtx: MachineLookupContext, kept: KeptDirectory,
): Promise<void> {
  const id = noticeId(kept.machineCode, kept.path, kept.branch ?? "", kept.kind);
  const logFields = { path: kept.path, kind: kept.kind };
  return tell(deps, groupId, machineCtx, { id, summary: `Kept ${kept.path} on ${kept.machineCode}: ${kept.text}`, wake: true, logFields });
}

/** 人没关成：同一个人、同一张单、同一个原因只说一次。 */
export function reportKeptMember(deps: ReapNoticeDeps, groupId: WorkGroupDocGroupId, machineCtx: MachineLookupContext, kept: KeptMember): Promise<void> {
  const id = noticeId("member", kept.member.terminalId, String(kept.issueNumber), kept.kind);
  return tell(deps, groupId, machineCtx, { id, summary: describeKeptMember(kept), wake: true });
}

/** 关成了：收件箱记一句，不叫醒负责人。 */
export function reportClosedIssue(deps: ReapNoticeDeps, groupId: WorkGroupDocGroupId, machineCtx: MachineLookupContext, closed: ClosedIssue): Promise<void> {
  const id = noticeId("closed", String(closed.issueNumber), ...closed.members.map((member) => member.terminalId));
  return tell(deps, groupId, machineCtx, { id, summary: describeClosedIssue(closed), wake: false });
}
