import type { WorkGroupMemberRecord, WorkGroupRosterDoc, WorkGroupWorktreeRecord } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { TreeProblem } from "./work-group-close-tree-check.ts";
import { buildClosedRecord, type ClosedMemberRecord } from "./work-group-closed-record.ts";
import { isPathInside } from "./work-group-gc-exec.ts";
import type { LiveView } from "./work-group-gc-rules.ts";
import { findChildHold } from "./work-group-disband-terminals.ts";
import { findMemberActivity, type MemberBusy } from "./work-group-member-activity.ts";
import { resolveTerminalRef, sameTerminalRef } from "./work-group-terminal-address.ts";

/** 花名册里的一个人；`closed` 是关他之前写下的底，写了就算决定要关。 */
export type ClosableMember = WorkGroupMemberRecord;
export type ClosableRoster = Pick<WorkGroupRosterDoc, "groupId" | "leadTerminalId" | "pendingCleanupDirs"> & { readonly members: readonly ClosableMember[] };

export interface KeptMember {
  readonly member: ClosableMember;
  readonly issueNumber: number;
  readonly kind: MemberBusy["kind"];
  readonly text: string;
}

export interface CloseMembersPorts {
  /** 现取终端名单和机器状态（严格视图）；取不到就抛错。 */
  readonly readLiveView: () => Promise<LiveView>;
  readonly checkTree: (tree: WorkGroupWorktreeRecord) => Promise<TreeProblem | null>;
  /** 状态之外还有什么让他不能关；没有返回 null，查不出来就抛错。 */
  readonly findHold: (member: ClosableMember, terminal: HerdrTerminal, view: LiveView) => Promise<MemberBusy | null>;
  /** 后台现查他的对话编号；没有就是 null。 */
  readonly findSessionId: (member: ClosableMember, terminal: HerdrTerminal) => Promise<string | null>;
  /** 把底写进花名册；已经有就不重写。人已不在花名册里、或成了负责人，返回 false。写不进去就抛错。 */
  readonly saveRecord: (member: ClosableMember, record: ClosedMemberRecord) => Promise<boolean>;
  /** 改主意不关了，把底撤掉。 */
  readonly dropRecord: (member: ClosableMember) => Promise<void>;
  readonly stopTerminal: (address: string) => Promise<void>;
  /** 刚起、任务还没送到：看着闲，其实不能关。 */
  readonly isStarting?: (member: ClosableMember) => boolean;
  readonly tellTree: (tree: WorkGroupWorktreeRecord, problem: TreeProblem) => Promise<void>;
  readonly tellMember: (kept: KeptMember) => Promise<void>;
  readonly logger: ServerLogger;
  readonly nowIso: string;
}

export interface CloseMembersInput {
  readonly roster: ClosableRoster;
  readonly issueNumber: number;
  /** 这张单登记的全部工作目录。 */
  readonly trees: readonly WorkGroupWorktreeRecord[];
}

/** `keepTrees` 为 true 时，这张单的目录这一轮都不许收。 */
export interface CloseMembersResult {
  readonly closed: readonly ClosableMember[];
  readonly keepTrees: boolean;
}

/** 这个人现在是什么情况。`mine` 才能关；`unknown` 是所在机器查不到。 */
type Standing =
  | { readonly kind: "mine" | "shared" | "other" | "unrecognized"; readonly terminal: HerdrTerminal }
  | { readonly kind: "lead" | "gone" | "unknown" };

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 登记给他的投放目录都属于哪些单。 */
function stagedIssues(roster: ClosableRoster, member: ClosableMember): readonly number[] {
  const own = roster.pendingCleanupDirs.filter((dir) => (member.agentId !== undefined && dir.agentId === member.agentId) || (dir.dirPath === member.stagedDir && dir.agentId === undefined));
  return own.flatMap((dir) => (dir.issueNumber === undefined ? [] : [dir.issueNumber]));
}

/** 标签读不成单号返回 null。 */
function labelIssues(terminal: HerdrTerminal): readonly number[] | null {
  const label = terminal.labels["orca.ticket"];
  if (label === undefined) return [];
  return /^[1-9]\d*$/u.test(label) ? [Number(label)] : null;
}

function judgeStanding(roster: ClosableRoster, member: ClosableMember, issueNumber: number, view: LiveView): Standing {
  const { terminals, machineCtx } = view;
  const refs = [member.terminalId, member.address, ...(member.agentId !== undefined ? [member.agentId] : [])];
  if (refs.some((ref) => sameTerminalRef(ref, roster.leadTerminalId, machineCtx))) return { kind: "lead" };
  const resolved = resolveTerminalRef(member.terminalId, machineCtx);
  if (resolved.isOffline) return { kind: "unknown" };
  const terminal = terminals.find((item) => item.state === "live" && resolveTerminalRef(item.address, machineCtx).terminalId === resolved.terminalId);
  if (terminal === undefined) return { kind: "gone" };
  const labelled = labelIssues(terminal);
  if (labelled === null || terminal.labels["group"] !== roster.groupId) return { kind: "unrecognized", terminal };
  const issues = new Set([...labelled, ...stagedIssues(roster, member)]);
  if (issues.size === 0) return { kind: "unrecognized", terminal };
  if (!issues.has(issueNumber)) return { kind: "other", terminal };
  return { kind: issues.size === 1 ? "mine" : "shared", terminal };
}

/** 子终端排在父终端前面：都能关时一轮关完，不把「名下还有子终端」白报一次。 */
function childrenFirst<T extends { readonly standing: Standing }>(items: readonly T[], { terminals, machineCtx }: LiveView): readonly T[] {
  const depth = ({ standing }: T): number => {
    let count = 0;
    let at = "terminal" in standing ? standing.terminal : undefined;
    while (at !== undefined && at.parent !== null && count <= terminals.length) {
      const parent: string = at.parent;
      at = terminals.find((item) => sameTerminalRef(item.address, parent, machineCtx));
      count += 1;
    }
    return count;
  };
  return [...items].sort((a, b) => depth(b) - depth(a));
}

class IssueCloser {
  private readonly ports: CloseMembersPorts;
  private readonly input: CloseMembersInput;

  constructor(ports: CloseMembersPorts, input: CloseMembersInput) {
    this.ports = ports;
    this.input = input;
  }

  async run(): Promise<CloseMembersResult> {
    const read = await this.readView();
    if (!read.ok) return { closed: [], keepTrees: true };
    const { view } = read;
    const { roster, issueNumber } = this.input;
    const present = roster.members.map((member) => ({ member, standing: judgeStanding(roster, member, issueNumber, view) }));
    for (const { member, standing } of present) if (standing.kind === "unrecognized") this.log("work_group_close_member_unrecognized", member);
    const mine = present.filter(({ standing }) => standing.kind === "mine");
    // 所在机器连不上、投放目录说他在做这张单：不知道他在不在，目录先留着。
    const unseen = present.filter(({ member, standing }) => standing.kind === "unknown" && stagedIssues(roster, member).includes(issueNumber));
    if (mine.length === 0 && unseen.length === 0 && !this.someoneInside(view)) return { closed: [], keepTrees: false };
    if (this.input.trees.length === 0) {
      // 没有登记的目录，就没有东西能证明这张单合入了。
      for (const { member } of mine) this.log("work_group_close_member_no_worktree", member);
      return { closed: [], keepTrees: true };
    }
    // 没有要关、要等的人时不整单留：交给收目录那一步逐个判，没过的那个它自己会挡。
    if (!(await this.treesPassed())) return { closed: [], keepTrees: mine.length > 0 || unseen.length > 0 };
    for (const { member } of unseen) this.log("work_group_close_member_machine_offline", member);
    const closed: ClosableMember[] = [];
    for (const { member } of childrenFirst(mine, view)) if ((await this.closeSafely(member)).closed) closed.push(member);
    return { closed, keepTrees: closed.length < mine.length || unseen.length > 0 };
  }

  /** 目录里有没有活终端，不管是谁：有就先核目录，把没过的原因说出来。能不能删由收目录那一步再认真查。 */
  private someoneInside({ terminals }: LiveView): boolean {
    return this.input.trees.some(({ worktreePath }) => worktreePath !== undefined && terminals.some((item) => item.state === "live" && isPathInside(item.cwd, worktreePath)));
  }

  /** 每个目录都核、都说，不在第一个没过的地方停。 */
  private async treesPassed(): Promise<boolean> {
    let passed = true;
    for (const tree of this.input.trees) {
      const problem = await this.ports.checkTree(tree);
      if (problem === null) continue;
      passed = false;
      await this.ports.tellTree(tree, problem);
    }
    return passed;
  }

  /** 一个人出错只留他，不影响同一张单里别的人。 */
  private async closeSafely(member: ClosableMember): Promise<{ readonly closed: boolean; readonly error?: string }> {
    try {
      return { closed: await this.closeOne(member) };
    } catch (err: unknown) {
      const error = describeError(err);
      this.ports.logger.warn("work_group_close_member_failed", { ...this.fields(member), error });
      return { closed: false, error };
    }
  }

  /** 先记后关；记完紧挨着再查一次，变了就撤掉记录、不关。 */
  private async closeOne(member: ClosableMember): Promise<boolean> {
    const before = await this.readTarget(member, member.closed !== undefined);
    if (before === "gone") return true;
    if (before === null) return false;
    if (member.closed === undefined && !(await this.ports.saveRecord(member, await this.buildRecord(member, before)))) {
      this.log("work_group_close_member_left_roster", member);
      return false;
    }
    const now = await this.readTarget(member, true);
    if (now === "gone") return true;
    if (now === null) return false;
    await this.ports.stopTerminal(now.address);
    this.log("work_group_member_closed", member);
    return true;
  }

  /** 现查这个人：能关就返回他的终端，不能关返回 null（该说的已经说了）。 */
  private async readTarget(member: ClosableMember, recorded: boolean): Promise<HerdrTerminal | "gone" | null> {
    let look = await this.lookAt(member);
    let startingBeforeLook = false;
    if (look !== null && look.standing.kind === "mine" && look.busy === null) {
      // 别的东西核起来慢，核完再现看一次人：动手前最后一步看的必须是他本人。
      const held = await this.ports.findHold(member, look.standing.terminal, look.view);
      // 名单取回的路上他可能刚起完：取之前还在起，这份名单里的「闲着」就不算数。
      startingBeforeLook = this.ports.isStarting?.(member) === true;
      look = held === null ? await this.lookAt(member) : { ...look, busy: held };
    }
    if (look === null) return null;
    const { standing, busy } = look;
    if (standing.kind === "gone") return "gone";
    // 起没起完放在最后问：前面每一步都要等，等的时候他可能才刚起。
    const starting = startingBeforeLook || this.ports.isStarting?.(member) === true;
    if (standing.kind === "mine" && busy === null && !starting) return standing.terminal;
    if (recorded) await this.ports.dropRecord(member);
    if (busy === null) this.log(starting ? "work_group_close_member_starting" : "work_group_close_member_changed", member, { standing: standing.kind });
    else await this.ports.tellMember({ member, issueNumber: this.input.issueNumber, ...busy });
    return null;
  }

  /** 现取名单认他是谁、在不在忙、有没有子终端；名单取不到返回 null。 */
  private async lookAt(member: ClosableMember): Promise<{ readonly view: LiveView; readonly standing: Standing; readonly busy: MemberBusy | null } | null> {
    const read = await this.readView();
    if (!read.ok) return null;
    const { view } = read;
    const standing = judgeStanding(this.input.roster, member, this.input.issueNumber, view);
    const busy = standing.kind === "mine" ? findMemberActivity(standing.terminal) ?? findChildHold(standing.terminal, view.terminals, view.machineCtx) : null;
    return { view, standing, busy };
  }

  private async buildRecord(member: ClosableMember, terminal: HerdrTerminal): Promise<ClosedMemberRecord> {
    return buildClosedRecord({ terminal, member, issueNumber: this.input.issueNumber, sessionId: (await this.findSessionId(member, terminal)).sessionId, closedAt: this.ports.nowIso });
  }

  /** 取不到对话编号照样关，底里写 null。 */
  private async findSessionId(member: ClosableMember, terminal: HerdrTerminal): Promise<{ readonly sessionId: string | null; readonly error?: string }> {
    try {
      return { sessionId: await this.ports.findSessionId(member, terminal) };
    } catch (err: unknown) {
      const error = describeError(err);
      this.log("work_group_close_member_session_unknown", member, { error });
      return { sessionId: null, error };
    }
  }

  /** 名单取不到：只记日志，下一轮再判。 */
  private async readView(): Promise<{ readonly ok: true; readonly view: LiveView } | { readonly ok: false; readonly error: string }> {
    try {
      return { ok: true, view: await this.ports.readLiveView() };
    } catch (err: unknown) {
      const error = describeError(err);
      this.ports.logger.info("work_group_close_members_view_unavailable", { groupId: this.input.roster.groupId, issueNumber: this.input.issueNumber, error });
      return { ok: false, error };
    }
  }

  private fields(member: Pick<ClosableMember, "terminalId" | "role">): Readonly<Record<string, unknown>> {
    return { groupId: this.input.roster.groupId, issueNumber: this.input.issueNumber, terminalId: member.terminalId, role: member.role };
  }

  private log(event: string, member: Pick<ClosableMember, "terminalId" | "role">, extra: Readonly<Record<string, unknown>> = {}): void {
    this.ports.logger.info(event, { ...this.fields(member), ...extra });
  }
}

/** 单子合入以后，先关掉只做这张单的人，再由调用方收目录。目录有一样没过，一个都不关；某个人没过，只留他和目录。 */
export function closeIssueMembers(ports: CloseMembersPorts, input: CloseMembersInput): Promise<CloseMembersResult> {
  return new IssueCloser(ports, input).run();
}
