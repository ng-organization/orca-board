import type { WorkGroupInboxEntry } from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ReportTarget } from "./work-group-inbox.ts";

/** 只有标签时，占位进收件箱后等多久还没等到正式的那条才叫醒负责人：盖得住一次正常请求的往返。 */
const DEFAULT_REPORT_LABEL_WAKE_DELAY_MS = 700;

/** 同一次上报照标签叫醒，失败这么多次就不再试：换单叫醒会给负责人贴新单号，又引来一次标签事件，不设上限会一直转下去。 */
const MAX_LABEL_WAKE_FAILURES = 3;

interface LabelWakeRecord {
  /** `waiting` 是还在等正式那句；`waking` 是等到点了，正在叫负责人；`idle` 是上次叫醒失败，等下次看到标签再试。 */
  phase: "idle" | "waiting" | "waking";
  failures: number;
}

export interface LabelWakeClaim {
  /** 等到点了，开始叫负责人：叫醒可能很慢，从这时起占位不再算「还在等」。 */
  readonly startWaking: () => void;
  /** 这次等待或叫醒结束；`failed` 为真时记一次失败，返回还会不会再试。 */
  readonly release: (failed: boolean) => boolean;
}

const labelWakes = new WeakMap<HerdrClientPort, Map<string, LabelWakeRecord>>();

function labelWakeKey(groupId: string, terminalId: string, seq: number): string {
  return `${groupId} ${terminalId} ${String(seq)}`;
}

/** 同一个「组 + 人 + 序号」同时只留一份等待或叫醒；已经有一份、或失败次数用完了，返回 null。 */
export function claimLabelWake(target: ReportTarget): LabelWakeClaim | null {
  const records = labelWakes.get(target.herdrClient) ?? new Map<string, LabelWakeRecord>();
  labelWakes.set(target.herdrClient, records);
  const key = labelWakeKey(target.groupId, target.resolvedMember.terminalId, target.seq);
  const record: LabelWakeRecord = records.get(key) ?? { phase: "idle", failures: 0 };
  if (record.phase !== "idle" || record.failures >= MAX_LABEL_WAKE_FAILURES) return null;
  record.phase = "waiting";
  records.set(key, record);
  return {
    startWaking: () => { record.phase = "waking"; },
    release: (failed) => {
      record.phase = "idle";
      if (failed) record.failures += 1;
      else records.delete(key);
      return record.failures < MAX_LABEL_WAKE_FAILURES;
    },
  };
}

/** 这份占位是不是还在等正式那句。只看本次后台运行的记录：重启后没有记录，不算在等。 */
export function isAwaitingFormalReport(herdrClient: HerdrClientPort, groupId: string, placeholder: Pick<WorkGroupInboxEntry, "from" | "seq">): boolean {
  return labelWakes.get(herdrClient)?.get(labelWakeKey(groupId, placeholder.from, placeholder.seq))?.phase === "waiting";
}

/** 等到该叫醒的时候把这份占用记成正在叫，返回 true；后台先关了就返回 false，重启后看到标签会重新等。 */
export function waitForReportWake(claim: LabelWakeClaim, delayMs: number = DEFAULT_REPORT_LABEL_WAKE_DELAY_MS, closeSignal?: AbortSignal): Promise<boolean> {
  if (closeSignal?.aborted === true) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onClose = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      closeSignal?.removeEventListener("abort", onClose);
      claim.startWaking();
      resolve(true);
    }, delayMs);
    timer.unref();
    closeSignal?.addEventListener("abort", onClose, { once: true });
  });
}
