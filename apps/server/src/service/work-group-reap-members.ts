import {
  LOCAL_MACHINE_CODE, MachineCodeSchema, WorkGroupRosterDocSchema, workGroupRosterDocName,
  type WorkGroupDocGroupId, type WorkGroupRosterDoc, type WorkGroupWorktreeRecord,
} from "@orca-board/contract";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { recognizeAgentProvider } from "./agent-recognition.ts";
import { getEffectiveCwd } from "./board-reconciler.ts";
import { closeIssueMembers, type ClosableMember, type CloseMembersPorts } from "./work-group-close-members.ts";
import { resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import { checkDirBeforeClosing, checkTreeBeforeClosing, type TreeProblem } from "./work-group-close-tree-check.ts";
import { findTerminalHold } from "./work-group-disband-terminals.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";
import { isPathInside, withRealPathCache, type GcRulesDeps } from "./work-group-gc-exec.ts";
import type { LiveView } from "./work-group-gc-rules.ts";
import type { MemberBusy } from "./work-group-member-activity.ts";
import { readAllWorkGroupRosters } from "./work-group-orphan-cleanup.ts";
import { reportClosedIssue, reportKeptDirectory, reportKeptMember } from "./work-group-reap-notice.ts";
import { isIssueCompleted } from "./work-group-scratch-rules.ts";
import { sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";

interface ReapMembersDeps {
  readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  /** 现查对话编号用；不给就只认启动参数里写着的。 */
  readonly sessionLocator?: SessionLocatorPort;
  readonly activeSpawningAgentIds?: ReadonlySet<string>;
  readonly logger: ServerLogger; readonly nowIso: string;
}

export interface CloseThenReapInput {
  readonly roster: WorkGroupRosterDoc;
  /** null 是巡检：看登记着工作目录的每一张单。 */
  readonly issueNumber: number | null;
  readonly gate: { readonly isCoolingDown: (key: string) => boolean; readonly recordSkip: (key: string) => void } | undefined;
  readonly machineCtx: MachineLookupContext;
  readonly readLiveView: () => Promise<LiveView>;
  readonly treeKey: (tree: WorkGroupWorktreeRecord) => string;
  /** 证明分支已合入的目录记在这里。 */
  readonly mergedTrees: Set<string>;
  readonly removedTrees: ReadonlySet<string>;
  /** 收目录；`keptIssues` 里的单这一轮不收。 */
  readonly reapTrees: (keptIssues: ReadonlySet<number>) => Promise<void>;
}

type RecordedTree = WorkGroupWorktreeRecord & { readonly repoPath: string; readonly worktreePath: string };
interface ClosedOnIssue {
  readonly issueNumber: number;
  readonly members: readonly ClosableMember[];
}

const isRecorded = (tree: WorkGroupWorktreeRecord): tree is RecordedTree => tree.repoPath !== undefined && tree.worktreePath !== undefined;

/** 按单号归好要处理的目录；一张单的目录全在冷却里就先不看它。 */
function issueTrees(input: CloseThenReapInput): ReadonlyMap<number, readonly RecordedTree[]> {
  const byIssue = new Map<number, RecordedTree[]>();
  for (const tree of input.roster.worktrees.filter(isRecorded)) {
    const issue = tree.issueNumber;
    if (issue === undefined || (input.issueNumber !== null && issue !== input.issueNumber)) continue;
    byIssue.set(issue, [...(byIssue.get(issue) ?? []), tree]);
  }
  // 按单回收时这张单没登记目录也要过一遍：有闲人没关成要记日志。
  if (input.issueNumber !== null && !byIssue.has(input.issueNumber)) byIssue.set(input.issueNumber, []);
  for (const [issue, trees] of byIssue) {
    if (trees.length > 0 && trees.every((tree) => input.gate?.isCoolingDown(input.treeKey(tree)) === true)) byIssue.delete(issue);
  }
  return byIssue;
}

/** 按最新花名册再认一次他还在、不是负责人。`change` 返回 null 表示这条不用写。 */
function updateMember(
  deps: ReapMembersDeps, input: CloseThenReapInput, terminalId: string, change: (member: ClosableMember) => ClosableMember | null,
): Promise<boolean> {
  const groupId: WorkGroupDocGroupId = input.roster.groupId;
  return casUpdateDoc<WorkGroupRosterDoc, boolean>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: workGroupRosterDocName(groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      const found = current?.members.find((member) => member.terminalId === terminalId);
      if (current === null || found === undefined || sameTerminalRef(found.terminalId, current.leadTerminalId, input.machineCtx)) {
        return { nextDoc: current, shouldWrite: false, result: false };
      }
      const next = change(found);
      if (next === null) return { nextDoc: current, shouldWrite: false, result: true };
      return { nextDoc: { ...current, members: current.members.map((member) => (member === found ? next : member)) }, shouldWrite: true, result: true };
    },
  });
}

async function findSessionId(deps: ReapMembersDeps, input: CloseThenReapInput, member: ClosableMember, terminal: HerdrTerminal): Promise<string | null> {
  const provider = recognizeAgentProvider({ terminal, persistedProvider: null });
  const [head, rest] = member.terminalId.split(":");
  const machineCode = MachineCodeSchema.parse(rest === undefined ? LOCAL_MACHINE_CODE : head);
  if (deps.sessionLocator === undefined || provider === null) return null;
  const machine = input.machineCtx.byCode.get(machineCode);
  const located = await deps.sessionLocator.locate({
    provider, machineCode, hcMachineName: machine?.hcMachineName ?? null, machineConnected: machine?.state === "connected",
    rootPid: terminal.pid ?? null, foregroundPid: terminal.foreground?.pid ?? null, cwd: getEffectiveCwd(terminal),
  });
  return located.kind === "located" ? located.session.sessionId : null;
}

/** 他现在待的目录里，不在这张单登记目录下的那些，逐个核有没有没存下来的东西。 */
async function findUnsavedElsewhere(
  git: GcRulesDeps, input: CloseThenReapInput, issueNumber: number, member: ClosableMember, terminal: HerdrTerminal,
): Promise<MemberBusy | null> {
  const [head, rest] = member.terminalId.split(":");
  const machineCode = rest === undefined ? LOCAL_MACHINE_CODE : head;
  const trees = input.roster.worktrees.filter((tree) => tree.issueNumber === issueNumber && tree.machineCode === machineCode);
  const dirs = [...new Set([terminal.cwd, getEffectiveCwd(terminal)])]
    .filter((dir) => !trees.some(({ worktreePath }) => worktreePath !== undefined && isPathInside(dir, worktreePath)));
  const machine = resolveOnlineMachine(machineCode ?? LOCAL_MACHINE_CODE, input.machineCtx)?.hcMachineName;
  for (const dir of dirs) {
    const text = machine === undefined ? `machine ${String(machineCode)} is not available` : await checkDirBeforeClosing(git, machine, dir);
    if (text !== null) return { kind: "unsaved_elsewhere", text };
  }
  return null;
}

function treeTeller(deps: ReapMembersDeps, input: CloseThenReapInput, issueNumber: number) {
  return async (tree: WorkGroupWorktreeRecord, problem: TreeProblem): Promise<void> => {
    if (problem.mergeProven) input.mergedTrees.add(input.treeKey(tree));
    // 巡检看全部单，正在干活的目录没合入是正常的，只有本来该收了的才说。
    const due = input.issueNumber !== null || problem.mergeProven || isIssueCompleted(input.roster, issueNumber);
    if (!due || tree.worktreePath === undefined) return;
    const kept = { machineCode: tree.machineCode, path: tree.worktreePath, branch: tree.branch, kind: problem.kind, text: problem.text };
    await reportKeptDirectory(deps, input.roster.groupId, input.machineCtx, kept);
  };
}

function closePorts(deps: ReapMembersDeps, input: CloseThenReapInput, issueNumber: number, readLiveView: () => Promise<LiveView>): CloseMembersPorts {
  const git = withRealPathCache({ client: deps.herdrClient });
  return {
    readLiveView,
    checkTree: async (tree) => {
      const machine = resolveOnlineMachine(tree.machineCode, input.machineCtx)?.hcMachineName;
      if (!isRecorded(tree) || machine === undefined) return { kind: "unknown", mergeProven: false, text: `machine ${tree.machineCode} is not available` };
      const problem = await checkTreeBeforeClosing(git, { machine, repoPath: tree.repoPath, worktreePath: tree.worktreePath, branch: tree.branch });
      if (problem === null) input.mergedTrees.add(input.treeKey(tree));
      return problem;
    },
    findHold: async (member, terminal, { terminals, machineCtx }) => {
      const rosters = await readAllWorkGroupRosters(deps.herdrClient);
      return findTerminalHold({ groupId: input.roster.groupId, terminal, rosters, terminals, machineCtx })
        ?? findUnsavedElsewhere(git, input, issueNumber, member, terminal);
    },
    findSessionId: (member, terminal) => findSessionId(deps, input, member, terminal),
    saveRecord: (member, closed) => updateMember(deps, input, member.terminalId, (found) => (found.closed === undefined ? { ...found, closed } : null)),
    dropRecord: async (member) => {
      await updateMember(deps, input, member.terminalId, ({ closed, ...rest }) => (closed === undefined ? null : rest));
    },
    stopTerminal: (address) => stopMemberTerminal(deps.herdrDispatch, address),
    isStarting: (member) => deps.activeSpawningAgentIds?.has(member.agentId ?? member.terminalId) === true,
    tellTree: treeTeller(deps, input, issueNumber),
    tellMember: (kept) => reportKeptMember(deps, input.roster.groupId, input.machineCtx, kept),
    logger: deps.logger,
    nowIso: deps.nowIso,
  };
}

interface IssueOutcome {
  readonly kept: boolean;
  /** 这一轮关了人时，这张单全部留了底、已经不在的人；没关人是空的。 */
  readonly closed: readonly ClosableMember[];
}

async function closeOneIssue(deps: ReapMembersDeps, input: CloseThenReapInput, issueNumber: number, trees: readonly RecordedTree[]): Promise<IssueOutcome> {
  // 名单取不到的那种没判过，不进冷却，下一轮再试。
  const seen: { unjudged: boolean; view: LiveView | null } = { unjudged: false, view: null };
  const readLiveView = async (): Promise<LiveView> => {
    try {
      seen.view = await input.readLiveView();
      return seen.view;
    } catch (err: unknown) {
      seen.unjudged = true;
      throw err;
    }
  };
  const result = await closeIssueMembers(closePorts(deps, input, issueNumber, readLiveView), { roster: input.roster, issueNumber, trees });
  if (result.keepTrees && !seen.unjudged) for (const tree of trees) input.gate?.recordSkip(input.treeKey(tree));
  if (result.closed.length === 0) return { kept: result.keepTrees, closed: [] };
  const now = new Set(result.closed.map((member) => member.terminalId));
  return { kept: result.keepTrees, closed: input.roster.members.filter((member) => now.has(member.terminalId) || goneEarlier(member, issueNumber, seen.view)) };
}

/** 以前为这张单关掉的（留了底、终端已经不在）：上一轮断在半路时，这一句要连他一起点名。 */
function goneEarlier(member: ClosableMember, issueNumber: number, view: LiveView | null): boolean {
  return view !== null && member.closed?.issueNumber === issueNumber
    && !view.terminals.some((item) => item.state === "live" && sameTerminalRef(item.address, member.address, view.machineCtx));
}

/** 单子合入的目录，先关掉只做那张单的人，再收目录；关了人的单记一句。 */
export async function closeThenReap(deps: ReapMembersDeps, input: CloseThenReapInput): Promise<void> {
  const keptIssues = new Set<number>();
  const closedIssues: ClosedOnIssue[] = [];
  for (const [issueNumber, trees] of issueTrees(input)) {
    const outcome = await closeOneIssue(deps, input, issueNumber, trees);
    if (outcome.kept) keptIssues.add(issueNumber);
    if (outcome.closed.length > 0) closedIssues.push({ issueNumber, members: outcome.closed });
  }
  await input.reapTrees(keptIssues);
  for (const { issueNumber, members } of closedIssues) {
    const removedTrees = input.roster.worktrees.filter((tree) => tree.issueNumber === issueNumber && input.removedTrees.has(input.treeKey(tree)));
    await reportClosedIssue(deps, input.roster.groupId, input.machineCtx, { issueNumber, members, removedTrees });
  }
}
