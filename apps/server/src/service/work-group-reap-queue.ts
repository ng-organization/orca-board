import type { WorkGroupRosterDoc } from "@orca-board/contract";
import { wtKey } from "./work-group-reap-removals.ts";

const tailByGroup = new Map<string, Promise<void>>();

/**
 * 同一个组的回收一个接一个做：按单回收和定时巡检常常同时跑，会重复关人、把对方刚收掉的目录当成没收成来报。
 * 整个后台进程共用；前一个失败也放行后一个。`task` 里不要再为同一个组排队。
 */
export function runInGroupQueue(groupId: string, task: () => Promise<void>): Promise<void> {
  const run = (tailByGroup.get(groupId) ?? Promise.resolve()).then(task);
  const leave = (): void => {
    if (tailByGroup.get(groupId) === tail) tailByGroup.delete(groupId);
  };
  const tail = run.then(leave, leave);
  tailByGroup.set(groupId, tail);
  return run;
}

/**
 * 排队前读的组文档可能旧了：已经摘掉的目录不再看，成员用最新的记录。
 * 只减不增：终端名单是在旧组文档之后列的，新登记的人不能算进来，否则会被当成已经退出。
 */
export function dropStaleEntries(seen: WorkGroupRosterDoc, latest: WorkGroupRosterDoc): WorkGroupRosterDoc {
  const registered = new Set(latest.worktrees.map(wtKey));
  const members = new Map(latest.members.map((member) => [member.terminalId, member]));
  return {
    ...seen,
    worktrees: seen.worktrees.filter((tree) => registered.has(wtKey(tree))),
    members: seen.members.map((member) => members.get(member.terminalId) ?? member),
  };
}
