import type { WorkGroupDocGroupId } from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ResolvedTerminalRef } from "./work-group-terminal-address.ts";

/** 只有标签时，占位进收件箱后等多久还没等到正式的那条才叫醒负责人：盖得住一次正常请求的往返。 */
const DEFAULT_REPORT_LABEL_WAKE_DELAY_MS = 700;

interface ReportLane {
  readonly herdrClient: HerdrClientPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly resolvedMember: ResolvedTerminalRef;
}

/** 每个后台（一个 herdr 端口）各有一套队列，按「组 + 上报的人」分开。 */
const laneTails = new WeakMap<HerdrClientPort, Map<string, Promise<void>>>();

/**
 * 同一个人的上报逐条处理：标签和请求同时到时，后一条要等前一条把两份文档都写完再判断。
 * 不同人互不等待（叫醒负责人可能卡住），两份文档靠版本冲突重试。
 */
export function runInReportLane<T>(lane: ReportLane, task: () => Promise<T>): Promise<T> {
  const tails = laneTails.get(lane.herdrClient) ?? new Map<string, Promise<void>>();
  laneTails.set(lane.herdrClient, tails);
  const key = `${lane.groupId} ${lane.resolvedMember.terminalId}`;
  const run = (tails.get(key) ?? Promise.resolve()).then(task);
  const release = (): void => {
    if (tails.get(key) === tail) tails.delete(key);
  };
  // 失败由 run 的调用方处理；这里只让下一条接着走。
  const tail: Promise<void> = run.then(release, release);
  tails.set(key, tail);
  return run;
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
