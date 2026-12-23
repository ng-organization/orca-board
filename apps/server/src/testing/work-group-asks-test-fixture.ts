// #1342 验收夹具：「要你定」的答复。文档、终端用 #805 的假 herdr-core，存储、事件总线、看板服务都是真的（内存 SQLite），不起后台。
// 答复服务从 work-group-answer-service.ts 运行时读取：没写时跑不过，但能过类型检查与 lint。
// 终端：t1 甲组负责人，t5、t6 甲组组员，t2 乙组负责人，t7 乙组组员，t8 本项目的对接，t9 本项目的调度；都在主控机上。
import { AgentIdSchema, ProjectIdSchema, ReportPayloadSchema } from "@orca-board/contract";
import type { AccountBindingEntry, AiProgramEntry, Identity, RoleEntry, Segment5BoardEvent, SupervisorNotice } from "@orca-board/contract";
import { vi } from "vitest";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus, type BoardEventBus } from "../service/event-bus.ts";
import type { ServicePartDeps } from "../service/service-parts.ts";
import { createWorkGroupService, type WorkGroupService } from "../service/work-group-service.ts";
import { FakeWorkGroupCore, toAddress } from "./work-groups-805-core-test-fixture.ts";
import { SupervisorCore } from "./work-groups-supervisor-core-test-fixture.ts";

export type Fields = Readonly<Record<string, unknown>>;

export const PROJECT = ProjectIdSchema.parse("repo:0123456789abcdef");
export const OTHER_PROJECT = ProjectIdSchema.parse("repo:fedcba9876543210");
export const GROUP_A = "wg-1342-aaaaaa";
export const GROUP_B = "wg-7-bbbbbb";
export const DISPATCH = "dispatch";
export const ISSUE_A = 1342;
const START = "2026-12-20T08:00:00.000Z";
const MARKER_AGENT = AgentIdSchema.parse("m1:marker");
const ANSWER_SERVICE = "../service/work-group-answer-service.ts";

const cleanups: (() => void | Promise<void>)[] = [];
export async function runAsksCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

/** 谁在调用：凭证的身份，加上凭证绑着的那个 AI。 */
export interface Caller {
  readonly identity: Identity;
  readonly boundAgentId: string | null;
}
export const OWNER: Caller = { identity: { kind: "owner" }, boundAgentId: null };

export function liaison(projectId = PROJECT): Caller {
  return { identity: { kind: "role", role: "liaison", machineCode: "m1", projectId, workGroupId: null, issueNumber: null }, boundAgentId: "m1:t8" };
}
export function groupRole(role: string, terminalId: string, groupId = GROUP_A): Caller {
  return {
    identity: { kind: "role", role, machineCode: "m1", projectId: PROJECT, workGroupId: `m1:${groupId}`, issueNumber: ISSUE_A },
    boundAgentId: terminalId,
  };
}
export const LEAD = groupRole("lead", "m1:t1");
/** 不进组的 AI；调度就是带 orca.dispatch 标签的那个终端。 */
export function standalone(terminalId = "m1:t9"): Caller {
  return { identity: { kind: "standalone_agent", machineCode: "m1", agentId: AgentIdSchema.parse(terminalId) }, boundAgentId: terminalId };
}

export function rosterDoc(groupId: string, fields: Fields = {}): Fields {
  return {
    groupId, projectId: PROJECT, issueNumber: groupId === GROUP_A ? ISSUE_A : 7, issueQueue: [], completedIssues: [],
    leadTerminalId: groupId === GROUP_A ? "m1:t1" : "m1:t2", configVersion: "a".repeat(64), createdAt: "2026-12-20T06:00:00.000Z",
    members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [], ...fields,
  };
}

export const QUESTION = "**Migrate now?** 3 tables still read the old database";
/** 收件箱里一条「要你定」，默认由 t5 报、还没人答。`from` 是 `t1` 的算负责人报的。 */
export function askEntry(id: string, fields: Fields = {}, ask: Fields | null = {}): Fields {
  const [from = "", seq = "1"] = id.split("#");
  const fromLead = from === "t1" || from === "t2";
  return {
    id, seq: Number(seq), time: "2026-12-20T07:00:00.000Z", from, role: from === "t9" ? "dispatcher" : fromLead ? "lead" : "worker",
    kind: "decide", summary: `${QUESTION} -> Wait (no rollback window)`, links: [], read: false,
    ...(ask === null ? {} : {
      ask: {
        question: QUESTION, options: ["Migrate", "Wait"], recommendation: "Wait", reason: "no rollback window", optionEffects: [null, null], version: 1,
        since: "2026-12-20T07:00:00.000Z", fromLead, issueNumber: from === "t9" ? null : ISSUE_A, projectId: PROJECT, ...ask,
      },
    }),
    ...fields,
  };
}

const EntrySchema = z.looseObject({
  id: z.string(), summary: z.string(), supersededBy: z.string().optional(), ask: z.looseObject({}).optional(),
  answer: z.looseObject({ text: z.string(), via: z.string(), by: z.looseObject({ kind: z.string() }), deliveredTo: z.string().nullable() }).optional(),
});
export type SeenEntry = z.infer<typeof EntrySchema>;
const InboxSchema = z.looseObject({ entries: z.array(EntrySchema) });
const AnswerResultSchema = z.union([
  z.object({ ok: z.literal(true), output: z.looseObject({ status: z.string(), entry: EntrySchema }) }),
  z.looseObject({ ok: z.literal(false), code: z.string(), message: z.string().optional() }),
]);
type AnswerResult = z.infer<typeof AnswerResultSchema>;

type ServiceDeps = Pick<ServicePartDeps, "herdrClient" | "herdrDispatch" | "boardService" | "store" | "eventBus" | "logger" | "now">;

/** 从叫醒、提醒的那句话里取出条目编号；没带就报出整句话。 */
export function entryIdIn(text: string | undefined): string {
  const id = /\[entry ([^\]\s]+)\]/u.exec(text ?? "")?.[1];
  if (id === undefined) throw new Error(`no [entry ...] in: ${text ?? "(nothing was sent)"}`);
  return id;
}

/** 出错写成错误码，成功写成 status，一眼能比。 */
export const outcomeOf = (result: AnswerResult): string => (result.ok ? result.output.status : result.code);

export async function callExport(modulePath: string, name: string, args: readonly unknown[]): Promise<unknown> {
  const loaded: unknown = await import(modulePath);
  const fn: unknown = Reflect.get(Object(loaded), name);
  if (typeof fn !== "function") throw new Error(`${modulePath} does not export a function named ${name}`);
  const result: unknown = Reflect.apply(fn, undefined, args);
  return result;
}

function recordEvents(eventBus: BoardEventBus): () => Promise<readonly Fields[]> {
  const seen: Segment5BoardEvent[] = [];
  const abort = new AbortController();
  let markers = 0;
  const pump = async (): Promise<void> => {
    const source = { getSnapshotProjects: () => [], getLiveAgents: () => [] };
    for await (const event of eventBus.subscribe(undefined, source, abort.signal)) seen.push(event);
  };
  const pumping = pump();
  cleanups.push(async () => { abort.abort(); await pumping; });
  // 推一条记号再等它到，前面该来的就都到了；「没推」也因此测得准。
  return async () => {
    markers += 1;
    eventBus.publishConversationUpdated(MARKER_AGENT, markers);
    await vi.waitFor(() => {
      if (!seen.some((event) => event.kind === "conversation_updated" && event.conversationSeq === markers)) throw new Error("events not delivered yet");
    }, { timeout: 1_000, interval: 5 });
    return seen.filter((event) => event.kind !== "conversation_updated").map((event) => ({ ...event }));
  };
}

export class AsksRig {
  readonly core = new FakeWorkGroupCore("/srv/work");
  /** 各个服务用同一个客户端对象，跟正式代码一样：答复的队按它分。 */
  client: FakeWorkGroupCore["client"] = this.core.client;
  readonly logs: unknown[] = [];
  readonly store: StoragePort;
  readonly dispatch: HerdrDispatchPort;
  readonly logger: ServerLogger;
  readonly events: () => Promise<readonly Fields[]>;
  nowIso = START;
  /** 每次真要往终端发话之前调一下；抛错就当没送到，返回 Promise 就停在送到一半，等它好了再送。 */
  beforeSend: (terminalId: string) => unknown = () => undefined;
  /** 每次写文档之前调一下；抛错就当没写成，返回 Promise 就停在写到一半，等它好了再写。 */
  beforeWrite: (docName: string) => unknown = () => undefined;
  private readonly eventBus: BoardEventBus;
  private readonly board: ReturnType<typeof createBoardService>;
  private groups: WorkGroupService | null = null;
  private answers: unknown = null;

  constructor() {
    this.store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    cleanups.push(() => { this.store.close(); });
    this.eventBus = createBoardEventBus({ store: this.store, retentionMaxEvents: 100, retentionMaxHours: 24, now: this.now });
    this.events = recordEvents(this.eventBus);
    const log = (event: string, fields?: unknown): void => { this.logs.push([event, fields]); };
    this.logger = { ...createNoopLogger(), debug: log, info: log, warn: log, error: log };
    this.dispatch = this.hookDispatch();
    this.board = createBoardService({
      herdrClient: this.core.client, store: this.store, eventBus: this.eventBus, logger: createNoopLogger(),
      projectResolver: {
        resolveProject: () => Promise.resolve({ kind: "remote_repo", id: PROJECT, machineCode: null, name: "widgets" }),
        lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
      },
      activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
    });
    cleanups.push(async () => { await this.board.stop(); this.core.detach(); });
  }

  readonly now = (): Date => new Date(this.nowIso);

  async start(): Promise<this> {
    await this.core.addTerminal("t1", { group: GROUP_A, "orca.role": "lead" });
    await this.core.addTerminal("t5", { group: GROUP_A, "orca.role": "worker" });
    await this.core.addTerminal("t6", { group: GROUP_A, "orca.role": "worker" });
    await this.core.addTerminal("t2", { group: GROUP_B, "orca.role": "lead" });
    await this.core.addTerminal("t7", { group: GROUP_B, "orca.role": "worker" });
    await this.core.addTerminal("t8", { "orca.role": "liaison", "orca.project": PROJECT });
    await this.core.addTerminal("t9", { "orca.role": "dispatcher", "orca.dispatch": "dispatch-1", "orca.project": PROJECT });
    this.core.writeDocDirect("owg-index", { groups: [GROUP_A, GROUP_B] });
    this.putRoster(GROUP_A);
    this.putRoster(GROUP_B);
    for (const groupId of [GROUP_A, GROUP_B, DISPATCH]) this.putInbox(groupId, []);
    await this.board.start();
    return this;
  }

  private hookDispatch(): HerdrDispatchPort {
    const inner = this.core.dispatch;
    return {
      ...inner,
      sendToTerminal: async (params) => { await this.beforeSend(toAddress(params.terminal)); return inner.sendToTerminal(params); },
      setDoc: async (params) => {
        await this.beforeWrite(params.name);
        if (inner.setDoc === undefined) throw new Error("fake herdr-core has no setDoc");
        return inner.setDoc(params);
      },
    };
  }

  putRoster(groupId: string, fields: Fields = {}): void { this.core.writeDocDirect(`owg-${groupId}`, rosterDoc(groupId, fields)); }
  putInbox(groupId: string, entries: readonly Fields[]): void { this.core.writeDocDirect(`oin-${groupId}`, { groupId, entries }); }
  inbox(groupId: string = GROUP_A): readonly SeenEntry[] { return InboxSchema.parse(this.core.readDoc(`oin-${groupId}`).value).entries; }

  entry(id: string, groupId: string = GROUP_A): SeenEntry {
    const found = this.inbox(groupId).find((entry) => entry.id === id);
    if (found === undefined) throw new Error(`inbox of ${groupId} has no ${id}`);
    return found;
  }

  /** 发给某个终端的话，按先后。 */
  textsTo(terminalId: string): readonly string[] { return this.core.sendsTo(terminalId).map((send) => send.text); }

  async inboxChanges(): Promise<readonly Fields[]> {
    return (await this.events()).filter((event) => event["kind"] === "inbox_changed");
  }

  /** 工作组服务用到才建：它带着巡检，会自己给对接发话。事件总线照答复服务那样一起给它。 */
  workGroups(): WorkGroupService {
    if (this.groups === null) {
      const options = {
        herdrClient: this.core.client, herdrDispatch: this.dispatch, boardService: this.board, store: this.store,
        configVersion: "a".repeat(64), logger: this.logger, now: this.now, eventBus: this.eventBus,
      };
      const created = createWorkGroupService(options);
      this.groups = created;
      cleanups.push(() => { created.close(); });
    }
    return this.groups;
  }

  /** 后台重启：巡检记在内存里的「提醒过哪些」全没了。 */
  restartWorkGroups(): void {
    this.groups?.close();
    this.groups = null;
  }

  report(groupId: string, from: string, seq: number, payload: Fields): ReturnType<WorkGroupService["reportWorkGroup"]> {
    return this.workGroups().reportWorkGroup({ kind: "owner" }, { groupId, from, seq, report: ReportPayloadSchema.parse(payload) });
  }

  /** 口径定的那几样依赖：答复服务和一次读全部收件箱都从这里拿。 */
  serviceDeps(): ServiceDeps {
    return {
      herdrClient: this.client, herdrDispatch: this.dispatch, boardService: this.board, store: this.store,
      eventBus: this.eventBus, logger: this.logger, now: this.now,
    };
  }

  private async callAnswers(method: "acceptAnswer" | "deliverAnswer" | "answer", args: readonly unknown[]): Promise<unknown> {
    this.answers ??= await callExport(ANSWER_SERVICE, "createWorkGroupAnswerService", [this.serviceDeps()]);
    const fn: unknown = Reflect.get(Object(this.answers), method);
    if (typeof fn !== "function") throw new Error(`answer service has no ${method}`);
    const result: unknown = await Reflect.apply(fn, this.answers, args);
    return result;
  }

  /** 收下和送出去连着跑。 */
  async answer(caller: Caller, input: Fields): Promise<AnswerResult> {
    return AnswerResultSchema.parse(await this.callAnswers("answer", [caller.identity, input, caller.boundAgentId]));
  }

  /** 只收下，返回交给 deliver 的那份。 */
  async accept(caller: Caller, input: Fields): Promise<unknown> {
    const accepted = await this.callAnswers("acceptAnswer", [caller.identity, input, caller.boundAgentId]);
    return z.object({ ok: z.literal(true), output: z.unknown() }).parse(accepted).output;
  }

  async deliver(accepted: unknown): Promise<AnswerResult> {
    return AnswerResultSchema.parse(await this.callAnswers("deliverAnswer", [accepted]));
  }
}

export function startAsksRig(): Promise<AsksRig> { return new AsksRig().start(); }

const PROGRAM: AiProgramEntry =
  { id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy", command: ["agy"], modelVendorRules: { gemini: "google" }, statusReporting: "osc7501" };
const LEAD_ROLE: RoleEntry =
  { id: "lead", layer: 2, displayName: "Lead", summary: "Lead", invocation: "cli", aiProgram: "agy", model: "gemini-4-neon-high", accountAlias: "acct-a",
    canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only" };
const BINDINGS: readonly AccountBindingEntry[] = ["acct-a", "acct-b"].map((accountAlias) =>
  ({ machineId: "m1", accountAlias, adapter: "custom", command: "acct-run", extraArgs: ["--account", accountAlias] }));
/** 换上来的新负责人的终端。 */
export const NEW_LEAD = "t51";

/** 换负责人途中插一手的地方，按先后；都只插一次。`sending` 拿到整段提示，抛错就是没发成；`inboxRead` 顶替换人途中的重读。 */
export interface RelaunchHooks extends Readonly<Partial<Record<"stalled" | "quota" | "launching" | "swapping" | "rereading", () => Promise<unknown>>>> {
  readonly inboxRead?: () => { readonly value: null; readonly version: number };
  readonly sending?: (prompt: string) => unknown;
}
interface Relaunched {
  /** 这一轮里关于换号的提醒。 */
  readonly notices: readonly SupervisorNotice[];
  /** 起过几个新终端。 */
  readonly runs: () => number;
  /** 再巡检一轮，返回关于负责人的提醒。 */
  readonly patrolAgain: () => Promise<readonly SupervisorNotice[]>;
}

function hookRelaunch(core: SupervisorCore, hooks: RelaunchHooks): Pick<ServiceDeps, "herdrClient" | "herdrDispatch"> {
  const missing = (method: string): Promise<never> => Promise.reject(new Error(`fake herdr-core has no ${method}`));
  const getDoc: NonNullable<ServiceDeps["herdrClient"]["getDoc"]> = (params) => core.client.getDoc?.(params) ?? missing("getDoc");
  const setDoc: NonNullable<HerdrDispatchPort["setDoc"]> = (params) => core.dispatch.setDoc?.(params) ?? missing("setDoc");
  let step: "before" | "launched" | "swapped" | "reread" = "before";
  return {
    herdrClient: {
      ...core.client,
      getDoc: async (params) => {
        if (params.name !== `oin-${GROUP_A}` || step !== "swapped") return getDoc(params);
        step = "reread"; await hooks.rereading?.();
        return hooks.inboxRead === undefined ? getDoc(params) : hooks.inboxRead();
      },
    },
    herdrDispatch: {
      ...core.dispatch,
      runTerminal: async (params) => { await hooks.launching?.(); step = "launched"; return core.dispatch.runTerminal(params); },
      setDoc: async (params) => {
        if (params.name === `owg-${GROUP_A}` && step === "launched") { await hooks.swapping?.(); step = "swapped"; }
        return setDoc(params);
      },
      sendToTerminal: async (params) => {
        if (params.terminal === NEW_LEAD) await hooks.sending?.(params.text);
        return core.dispatch.sendToTerminal(params);
      },
    },
  };
}

/** t1 额度用完停住，巡检一轮把它换成 NEW_LEAD；从「等全部组」的正式入口走。 */
export async function relaunchLead(rig: AsksRig, hooks: RelaunchHooks): Promise<Relaunched> {
  const core = new SupervisorCore(rig.core, { now: rig.now, nowMs: () => rig.now().getTime(), advanceMinutes: () => undefined });
  const ports = hookRelaunch(core, hooks);
  rig.client = ports.herdrClient;
  core.setScreen("t1", "Wait until quota resets (in 2h).");
  await core.setStatus("t1", "blocked");
  await hooks.stalled?.();
  let quotaReads = 0;
  const listQuota = async (): Promise<never> => {
    quotaReads += 1;
    if (quotaReads === 1) await hooks.quota?.();
    throw new Error("quota is offline");
  };
  const groups = createWorkGroupService({
    ...rig.serviceDeps(), ...ports, configVersion: "a".repeat(64), roles: [LEAD_ROLE], aiPrograms: [PROGRAM], accountBindings: BINDINGS, getApiBaseUrl: () => "local-api", authService: createAuthService({ store: rig.store, logger: rig.logger, credentialFileStore: null, ownerTokenOverride: null }),
    quotaService: { listQuota, resolveAgentQuotaAccount: () => null, dispose: () => undefined },
  });
  cleanups.push(() => { groups.close(); });
  const patrol = async (prefix: string): Promise<readonly SupervisorNotice[]> => {
    const result = await groups.waitAllWorkGroups(OWNER.identity, { timeoutSeconds: 0.05, includeMainAhead: false });
    if (!result.ok) throw new Error(`patrol failed: ${JSON.stringify(result)}`);
    return result.output.notices.filter((notice) => notice.groupId === GROUP_A && notice.kind.startsWith(prefix));
  };
  return { notices: await patrol("quota_"), runs: () => core.runs.length, patrolAgain: () => patrol("lead_") };
}
