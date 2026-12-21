// #1139 验收夹具：按单立即回收（共享合入判定、持久化清理清单）。
// 真后台（startServer）+ #805 假 herdr-core + #1098 编排队列夹具，全部经 HTTP 调用；外加：
// - 真 git 仓库（work-groups-reap-git-test-fixture.ts），herdr-core 的 machine.exec 在本机真跑：
//   git / rm / rmdir / mkdir 只在路径落在测试根目录下时真跑（否则拒绝、退出 1），test / realpath / ls 这类只读命令照跑，
//   gh 交给假 GitHub（work-groups-reap-github-test-fixture.ts），其余命令（hc、herdr、tmutil 等）只记下、回退出 0；
// - 终端的 cwd 可以指定（活终端在工作目录里时不许收）。
//
// 测试约定的接口与字段（见 #1139 评论「接口与数据契约约定」）：
// - owg-<groupId>.worktrees[] 带可选 issueNumber；另有 scratchDirs[] { machineCode, path, repoPath?, issueNumber? }、
//   pendingCleanupDirs[] { machineCode, dirPath, agentId?, issueNumber? }、isolatedSessions[] { machineCode, sessionName, agentId?, issueNumber? }，
//   老文档没有这几项时按 [] 读；
// - 负责人报 done 推进到下一张单（或 POST /work-groups/{groupId}/merge 终态 merged）后，立即按单回收刚完成（合入）的那张单；
// - 隔离会话「收到停止命令」= 经 machine.exec 跑的命令参数里带会话名且带 stop / kill 一类动词，或对会话名调了 terminal.kill / rm。
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { LEAD, SETTLE, boot, report } from "./work-groups-805-test-fixture.ts";
import { createQueueHarness, startQueueGroup, type QueueHarness } from "./work-groups-queue-1098-test-fixture.ts";
import { createReapWorld, type BranchSpec, type ReapWorld } from "./work-groups-reap-git-test-fixture.ts";
import { createFakeGithub, type FakeGithub } from "./work-groups-reap-github-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

export const FIRST = 101;
export const SECOND = 102;
const M1 = LOCAL_MACHINE_CODE;
const READ_ONLY = new Set(["test", "[", "realpath", "readlink", "ls", "stat", "find", "pwd"]);
const CONFINED = new Set(["git", "rm", "rmdir", "mkdir"]);
const STOP_VERB = /\b(?:stop|kill|kill-server|kill-session|shutdown|quit|exit|rm|remove|close)\b/u;

interface ExecRecord {
  readonly machineName: string;
  readonly argv: readonly string[];
}

export interface ReapHarness extends QueueHarness {
  readonly world: ReapWorld;
  readonly github: FakeGithub;
  /** 后台经 machine.exec 发出的每一条命令。 */
  readonly execs: readonly ExecRecord[];
}

const inside = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);

function confined(argv: readonly string[], cwd: string | undefined, root: string): boolean {
  const [bin, ...args] = argv;
  if (bin === "git") {
    const at = args.indexOf("-C");
    const dir = at !== -1 ? args[at + 1] : cwd;
    return dir !== undefined && inside(dir, root);
  }
  const paths = args.filter((arg) => arg.startsWith("/"));
  return paths.length > 0 && paths.every((path) => inside(path, root));
}

function runLocal(argv: readonly string[], cwd: string, timeoutSeconds: number): Promise<HerdrExecResult> {
  const [bin = "", ...args] = argv;
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, env: isolatedGitEnv(), encoding: "buffer", timeout: timeoutSeconds * 1_000 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : 127;
      resolve(fakeHcExecResult({ stdout, stderr, code, timedOut: err?.killed === true }));
    });
  });
}

function localExec(params: RemoteExecParams, root: string, github: FakeGithub, log: ExecRecord[]): Promise<HerdrExecResult> {
  log.push({ machineName: params.machineName, argv: [...params.argv] });
  const bin = basename(params.argv[0] ?? "");
  if (bin === "gh") return Promise.resolve(fakeHcExecResult(github.answerGh(params.argv.slice(1))));
  if (READ_ONLY.has(bin)) return runLocal(params.argv, params.cwd ?? root, params.timeoutSeconds);
  if (!CONFINED.has(bin)) return Promise.resolve(fakeHcExecResult());
  if (!confined(params.argv, params.cwd, root)) {
    return Promise.resolve(fakeHcExecResult({ code: 1, stderr: `#1139 fixture refused a path outside the test root: ${params.argv.join(" ")}\n` }));
  }
  return runLocal(params.argv, params.cwd ?? root, params.timeoutSeconds);
}

/** 两张单（101、102）的队列夹具 + 真 git 仓库 + 假 GitHub；git 仓库放在假 herdr-core 的临时根目录下，随 #805 清理一起删。 */
export async function createReapHarness(specs: readonly BranchSpec[]): Promise<ReapHarness> {
  const qh = await createQueueHarness(FIRST);
  const world = createReapWorld(realpathSync(qh.root), specs);
  const github = createFakeGithub(world.prs);
  const execs: ExecRecord[] = [];
  const client: HerdrClientPort = { ...qh.ports.client, execOnMachine: (params) => localExec(params, world.root, github, execs) };
  return { ...qh, world, github, execs, ports: { client, dispatch: qh.ports.dispatch } };
}

/** 起后台并开一个 [101, 102] 的组。 */
export async function bootReapGroup(rh: ReapHarness): Promise<{ readonly server: RunningServer; readonly groupId: string }> {
  const { server } = await boot(rh, undefined, rh.ports, rh.github.serverOptions);
  const groupId = await startQueueGroup(server, [FIRST, SECOND]);
  return { server, groupId };
}

export function worktreeRecord(rh: ReapHarness, branch: string, issueNumber: number): Readonly<Record<string, unknown>> {
  return { machineCode: M1, branch, repoPath: rh.world.repoPath, worktreePath: rh.world.worktreePath(branch), issueNumber };
}

export function memberRecord(id: string): Readonly<Record<string, unknown>> {
  return { terminalId: id, address: toAddress(id), role: "worker", deliveredReportSeq: 0, agentId: id };
}

export interface RosterSeed {
  readonly members?: readonly unknown[];
  readonly worktrees?: readonly unknown[];
  readonly scratchDirs?: readonly unknown[];
  readonly pendingCleanupDirs?: readonly unknown[];
  readonly isolatedSessions?: readonly unknown[];
}

const SeedBaseSchema = z.looseObject({ members: z.array(z.unknown()) });

/** 往 owg-<groupId> 补登记（成员追加，其余整项写入），并在 orca-merges 里放好本组已合入 PR 的 merged 任务。 */
export function seedRoster(rh: ReapHarness, groupId: string, seed: RosterSeed): void {
  const name = `owg-${groupId}`;
  const current = SeedBaseSchema.parse(rh.core.readDoc(name).value);
  rh.core.writeDocDirect(name, { ...current, ...seed, members: [...current.members, ...(seed.members ?? [])] });
  rh.core.writeDocDirect("orca-merges", rh.github.mergesDoc(groupId));
}

/** 负责人报 done 第 101 张单（links 带 `branch` 的 PR 链接），推进到 102。 */
export function leadDoneFirst(server: RunningServer, rh: ReapHarness, groupId: string, branch: string): Promise<ApiResult> {
  return report(server, groupId, LEAD, 1, {
    kind: "done", summary: `Done #${String(FIRST)}, PR merged`, links: [rh.github.prUrl(rh.github.prOf(branch))],
    evidence: "checks green, PR merged", issueNumber: FIRST,
  });
}

const RosterListsSchema = z.looseObject({
  members: z.array(z.looseObject({ terminalId: z.string() })),
  worktrees: z.array(z.looseObject({ branch: z.string() })).optional(),
  scratchDirs: z.array(z.looseObject({ path: z.string() })).optional(),
  pendingCleanupDirs: z.array(z.looseObject({ dirPath: z.string() })).optional(),
  isolatedSessions: z.array(z.looseObject({ sessionName: z.string() })).optional(),
});

export interface RosterLists {
  readonly memberIds: readonly string[];
  readonly worktreeBranches: readonly string[];
  readonly scratchPaths: readonly string[];
  readonly cleanupDirs: readonly string[];
  readonly sessions: readonly string[];
}

/** owg-<groupId> 里现在登记着的成员、工作目录分支、验收临时目录、待清理角色目录与隔离会话。 */
export function rosterLists(rh: ReapHarness, groupId: string): RosterLists {
  const roster = RosterListsSchema.parse(rh.core.readDoc(`owg-${groupId}`).value);
  return {
    memberIds: roster.members.map((m) => m.terminalId),
    worktreeBranches: (roster.worktrees ?? []).map((w) => w.branch),
    scratchPaths: (roster.scratchDirs ?? []).map((s) => s.path),
    cleanupDirs: (roster.pendingCleanupDirs ?? []).map((d) => d.dirPath),
    sessions: (roster.isolatedSessions ?? []).map((s) => s.sessionName),
  };
}

/** 等后台收掉 `branch`：工作目录删了、从组文档移除、本地分支删了。 */
export async function expectWorktreeReaped(rh: ReapHarness, groupId: string, branch: string): Promise<void> {
  const path = rh.world.worktreePath(branch);
  await vi.waitFor(() => {
    expect(existsSync(path), `${branch}: worktree directory should be removed`).toBe(false);
    expect(rosterLists(rh, groupId).worktreeBranches, `${branch}: record should leave owg-${groupId}.worktrees`).not.toContain(branch);
    expect(rh.world.branchExists(branch), `${branch}: merged local branch should be deleted`).toBe(false);
  }, SETTLE);
}

/** `branch` 原样保留：工作目录在、本地分支在、组文档里的登记也在。 */
export function expectWorktreeKept(rh: ReapHarness, groupId: string, branch: string, why: string): void {
  expect(existsSync(rh.world.worktreePath(branch)), `${branch} (${why}): worktree directory must be kept`).toBe(true);
  expect(rh.world.branchExists(branch), `${branch} (${why}): local branch must be kept`).toBe(true);
  expect(rosterLists(rh, groupId).worktreeBranches, `${branch} (${why}): record must stay in owg-${groupId}.worktrees`).toContain(branch);
}

/** 后台对隔离会话 `sessionName` 发过的停止命令（machine.exec 带会话名与停止动词，或 terminal.kill / rm 会话名）。 */
export function stopRequests(rh: ReapHarness, sessionName: string): readonly string[] {
  const execs = rh.execs.map((e) => e.argv.join(" ")).filter((text) => text.includes(sessionName) && STOP_VERB.test(text));
  return [...execs, ...[...rh.core.kills, ...rh.core.removes].filter((target) => target.includes(sessionName))];
}
