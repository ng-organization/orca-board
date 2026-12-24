// 工作组测试共用夹具：在假 herdr-core 上只用内存搭起工作组服务与看板（不起后台、不落盘），直接调服务。
// 接线照后台的来：看板经带观察者的 herdr 端口收快照和事件，观察者再转给工作组服务，所以对账跟真后台走同一条路。
// 每次都是一份全新的空存储：在同一个假核心上关掉再起一次，就是「换空数据目录重启」。
import {
  ProjectIdSchema, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type Identity, type ReportPayload, type ReportWorkGroupOutput, type WorkGroupDocGroupId, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { loadOrchestrationConfig, type LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import type { AuthService } from "../service/auth-service.ts";
import type { BoardService } from "../service/board-service.ts";
import { wrapHerdrClientWithObserver, type HerdrActivityObserver } from "../service/work-group-report-labels.ts";
import { createWorkGroupService, type WorkGroupResult, type WorkGroupService } from "../service/work-group-service.ts";
import { FakeWorkGroupCore, toAddress } from "./work-group-core-test-fixture.ts";
import { createMemoryBoard } from "./work-group-memory-board-test-fixture.ts";

export const OWNER: Identity = { kind: "owner" };
export const LEAD = "m1:t1";
export const PROJECT = ProjectIdSchema.parse("repo:0123456789abcdef");
export const ISSUE = 123456;
/** 快照和事件是后台自己异步对账的，等结果用这一份时限（只轮询，不固定等）。 */
export const SETTLE = { timeout: 2_000, interval: 20 } as const;

export interface MemoryWorkGroups {
  readonly core: FakeWorkGroupCore;
  readonly service: WorkGroupService;
  readonly boardService: BoardService;
  readonly authService: AuthService;
  readonly ownerToken: string;
  readonly logger: ServerLogger;
  readonly orchestration: LoadedOrchestrationConfig;
  /** 服务和看板记下的告警事件名，按先后。 */
  readonly warnings: readonly string[];
  /** 关掉这一份；可以重复调，没调的由 closeMemoryWorkGroups 收拾。 */
  readonly close: () => Promise<void>;
}

const running: MemoryWorkGroups[] = [];

/** 放进 afterEach：关掉本条用例起过、还没关的。 */
export async function closeMemoryWorkGroups(): Promise<void> {
  while (running.length > 0) await running.pop()?.close();
}

/** 一台新的假 herdr-core：负责人终端 m1:t1，外加 `terminals`。 */
export async function memoryCore(...terminals: readonly string[]): Promise<FakeWorkGroupCore> {
  const core = new FakeWorkGroupCore("/tmp/orca-memory-work-group");
  for (const id of [LEAD, ...terminals]) await core.addTerminal(id);
  return core;
}

interface MemoryOptions {
  /** 编排配置的本机覆盖层。 */
  readonly toml?: string;
  /** 在假核心外面包了一层的端口；不给就用假核心自己的。 */
  readonly ports?: { readonly client: HerdrClientPort; readonly dispatch: HerdrDispatchPort };
  /** 工作组服务不接凭证服务。 */
  readonly withoutAuth?: true;
  /** 只有标签、没等到正式上报时，隔多久叫醒负责人；不给就用服务的默认值。 */
  readonly reportLabelWakeDelayMs?: number;
}

export async function startMemoryWorkGroups(core: FakeWorkGroupCore, options: MemoryOptions = {}): Promise<MemoryWorkGroups> {
  const { client, dispatch } = options.ports ?? core;
  const orchestration = await loadOrchestrationConfig(options.toml !== undefined ? { localOverrideToml: options.toml } : undefined);
  const warnings: string[] = [];
  const logger: ServerLogger = { ...createNoopLogger(), warn: (event) => { warnings.push(event); } };
  let observer: HerdrActivityObserver | null = null;
  const board = createMemoryBoard(wrapHerdrClientWithObserver(client, () => observer), logger);
  const { boardService, store, authService, ownerToken } = board;
  const service = createWorkGroupService({
    herdrClient: client, herdrDispatch: dispatch, boardService, store, ...(options.withoutAuth === true ? {} : { authService }),
    configVersion: orchestration.version, roles: orchestration.roles, logger,
    ...(options.reportLabelWakeDelayMs !== undefined ? { reportLabelWakeDelayMs: options.reportLabelWakeDelayMs } : {}),
  });
  observer = { onSnapshot: (s) => service.handleHerdrSnapshot(s), onEvent: (e) => service.handleHerdrFactEvent(e) };
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    service.close();
    core.detach();
    await board.close();
  };
  const started: MemoryWorkGroups = { core, service, boardService, authService, ownerToken, logger, orchestration, warnings, close };
  running.push(started);
  await boardService.start();
  return started;
}

/** 取成功的返回；没成功就把错误码和说明抛出来。 */
export function output<T>(result: WorkGroupResult<T>): T {
  if (!result.ok) throw new Error(`work group call failed: ${JSON.stringify(result)}`);
  return result.output;
}

export async function startGroup(wg: MemoryWorkGroups, leadTerminalId: string = LEAD): Promise<WorkGroupDocGroupId> {
  return output(await wg.service.startWorkGroup(OWNER, { projectId: PROJECT, issueNumber: ISSUE, leadTerminalId })).groupId;
}

/** 组内成员终端：带 group / orca.role 标签。 */
export function joinGroup(core: FakeWorkGroupCore, id: string, groupId: string, role = "worker"): Promise<void> {
  return core.addTerminal(id, { group: groupId, "orca.role": role });
}

export function doneReport(tag: string): ReportPayload {
  return { kind: "done", summary: `done ${tag}`, links: [`https://example.com/org/repo/pull/${tag}`], evidence: `EVIDENCE-${tag} checks green` };
}

export function sendReport(
  wg: MemoryWorkGroups, groupId: WorkGroupDocGroupId, from: string, seq: number, report: ReportPayload,
): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
  return wg.service.reportWorkGroup(OWNER, { groupId, from, seq, report });
}

export function rosterOf(core: FakeWorkGroupCore, groupId: WorkGroupDocGroupId): WorkGroupRosterDoc {
  return WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(groupId)).value);
}

export function inboxOf(core: FakeWorkGroupCore, groupId: WorkGroupDocGroupId): readonly WorkGroupInboxEntry[] {
  return WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(groupId)).value).entries;
}

/** 收件箱里各条的序号，照文档里的先后。 */
export function inboxSeqs(core: FakeWorkGroupCore, groupId: WorkGroupDocGroupId): readonly number[] {
  return inboxOf(core, groupId).map((entry) => entry.seq);
}

/** 花名册里成员 `id` 已送达的序号；还不在花名册里时为 null。 */
export function deliveredSeq(core: FakeWorkGroupCore, groupId: WorkGroupDocGroupId, id: string): number | null {
  return rosterOf(core, groupId).members.find((m) => m.address === toAddress(id))?.deliveredReportSeq ?? null;
}
