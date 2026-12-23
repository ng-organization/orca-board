import type { WorkGroupWorktreeRecord } from "@orca-board/contract";
import type { ClosableMember, KeptMember } from "./work-group-close-members.ts";

const describeMember = ({ terminalId, role }: Pick<ClosableMember, "terminalId" | "role">): string => `${terminalId} (${role})`;

/** 没关成：是谁、哪张单、哪一样没过。 */
export function describeKeptMember({ member, issueNumber, text }: KeptMember): string {
  return `Kept ${describeMember(member)} on #${String(issueNumber)} open: ${text}`;
}

export interface ClosedIssue {
  readonly issueNumber: number;
  readonly members: readonly Pick<ClosableMember, "terminalId" | "role">[];
  /** 这一轮收掉的工作目录。 */
  readonly removedTrees: readonly Pick<WorkGroupWorktreeRecord, "machineCode" | "worktreePath" | "branch">[];
}

/** 关成了：关了谁、收了什么，一句话。 */
export function describeClosedIssue({ issueNumber, members, removedTrees }: ClosedIssue): string {
  const removed = removedTrees.map(({ machineCode, worktreePath, branch }) => `${worktreePath ?? "worktree"} on ${machineCode} (branch ${branch})`);
  return `Closed ${members.map(describeMember).join(", ")} after #${String(issueNumber)} was merged; ${removed.length > 0 ? `removed ${removed.join(", ")}` : "no worktree removed yet"}`;
}
