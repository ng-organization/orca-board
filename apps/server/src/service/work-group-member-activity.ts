import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";

/** 哪一样没过；跟着人一起决定这句话说没说过。 */
export type MemberBusyKind = "working" | "background_task" | "waiting" | "status_unknown" | "leads_other_group" | "child_terminals" | "unsaved_elsewhere";
export interface MemberBusy {
  readonly kind: MemberBusyKind;
  readonly text: string;
}

type StatusWord = HerdrStatus["state"];
/** 只有这两个词算停着；`blocked` 是在等人批，`error` 是出了错没做完，都不许当成停着。 */
const RESTING: ReadonlySet<StatusWord> = new Set(["idle", "done"]);
/** 后台任务只有这两个词算结束。 */
const TASK_ENDED: ReadonlySet<StatusWord> = new Set(["done", "error"]);

/**
 * 这个终端还有没有活；停着返回 null。#1378 的共用判断做好以后，换成它的。
 * herdr-core 没有后台任务时不报 `records`，所以没有这个字段就是没有后台活；终端没有状态才是没查到。
 */
export function findMemberActivity(terminal: Pick<HerdrTerminal, "status" | "records">): MemberBusy | null {
  const state = terminal.status?.state;
  if (state === undefined) return { kind: "status_unknown", text: "its terminal reports no status, so it is not known whether it is still working" };
  if (state === "working") return { kind: "working", text: "it is still working" };
  if (!RESTING.has(state)) return { kind: "waiting", text: `it stopped in state "${state}" and needs attention` };
  const running = Object.values(terminal.records ?? {}).filter((task) => !TASK_ENDED.has(task.state)).length;
  return running === 0 ? null : { kind: "background_task", text: `background tasks still running: ${String(running)}` };
}
