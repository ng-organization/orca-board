import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ReportTarget } from "./work-group-inbox.ts";

/** 只有标签时，占位进收件箱后等多久还没等到正式的那条才叫醒负责人：盖得住一次正常请求的往返。 */
const DEFAULT_REPORT_LABEL_WAKE_DELAY_MS = 700;

/** 同一次上报照标签叫醒，失败这么多次就不再试：换单叫醒会给负责人贴新单号，又引来一次标签事件，不设上限会一直转下去。 */
const MAX_LABEL_WAKE_FAILURES = 3;

interface LabelWakeRecord {
  active: boolean;
  failures: number;
}

export interface LabelWakeClaim {
  /** 这次等待或叫醒结束；`failed` 为真时记一次失败，返回还会不会再试。 */
  readonly release: (failed: boolean) => boolean;
}

const labelWakes = new WeakMap<HerdrClientPort, Map<string, LabelWakeRecord>>();

/** 同一个「组 + 人 + 序号」同时只留一份等待或叫醒；已经有一份、或失败次数用完了，返回 null。 */
export function claimLabelWake(target: ReportTarget): LabelWakeClaim | null {
  const records = labelWakes.get(target.herdrClient) ?? new Map<string, LabelWakeRecord>();
  labelWakes.set(target.herdrClient, records);
  const key = `${target.groupId} ${target.resolvedMember.terminalId} ${String(target.seq)}`;
  const record = records.get(key) ?? { active: false, failures: 0 };
  if (record.active || record.failures >= MAX_LABEL_WAKE_FAILURES) return null;
  record.active = true;
  records.set(key, record);
  return {
    release: (failed) => {
      record.active = false;
      if (failed) record.failures += 1;
      else records.delete(key);
      return record.failures < MAX_LABEL_WAKE_FAILURES;
    },
  };
}

/** 等到该叫醒的时候返回 true；后台先关了就返回 false，重启后看到标签会重新等。 */
export function waitForReportWake(delayMs: number = DEFAULT_REPORT_LABEL_WAKE_DELAY_MS, closeSignal?: AbortSignal): Promise<boolean> {
  if (closeSignal?.aborted === true) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onClose = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      closeSignal?.removeEventListener("abort", onClose);
      resolve(true);
    }, delayMs);
    timer.unref();
    closeSignal?.addEventListener("abort", onClose, { once: true });
  });
}
