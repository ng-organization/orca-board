// 进度总览取数的假 deps：看板、共享文档、提问、gh 都在内存里，流水账是真的内存数据库。
// 被测模块在运行时读取：没写时测试跑不过，但能过类型检查与 lint。时间只看 `world.nowMs`。
import {
  ListAgentsOutputSchema, ListQuestionsOutputSchema, WORK_GROUPS_INDEX_DOC_NAME, workGroupRosterDocName,
  type AgentSummary, type ListAgentsOutput,
} from "@orca-board/contract";
import { z } from "zod";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { getWorkJournal, type JournalEntry, type JournalEntryDraft } from "../adapters/sqlite/sqlite-work-journal.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { getJournalMemory } from "./work-journal-pending.ts";
import { FakeGithub, REMOTE, type FakeIssue } from "./work-overview-github-test-fixture.ts";

const SOURCES_MODULE = "./work-overview-sources.ts";
export const PROJECT = "repo:0123456789abcdef";
export const OTHER_PROJECT = "repo:fedcba9876543210";
export const OTHER_REMOTE = "github.com/acme/gadgets";
export const REVIEW_LABEL = "ready-for-human";
export const HOUR_MS = 60 * 60 * 1_000;
export const MINUTE_MS = 60 * 1_000;
const START_MS = Date.parse("2026-12-20T18:00:00.000Z");
/** 开头那一刻往前 `ms`。 */
export const ago = (ms: number): string => new Date(START_MS - ms).toISOString();

export const labeled = (at: string, label = REVIEW_LABEL): NonNullable<FakeIssue["timeline"]>[number] => ({ event: "labeled", label, at });
/** 关了很久、列表里不会有的单。 */
export const oldIssue = (number: number, fields: Partial<FakeIssue> = {}): FakeIssue =>
  ({ number, title: `Closed long ago ${String(number)}`, state: "CLOSED", closedAt: ago(90 * 24 * HOUR_MS), ...fields });

type Fields = Readonly<Record<string, unknown>>;
const SourceSchema = z.looseObject({ ok: z.boolean(), value: z.unknown().optional(), gaps: z.array(z.unknown()) });
const LoadedSchema = z.looseObject({
  now: z.string(), waitingAgents: SourceSchema, openReports: SourceSchema, reviewIssues: SourceSchema, openIssues: SourceSchema,
  mergedEntries: SourceSchema, groupQueues: SourceSchema, issueInfo: SourceSchema, projects: SourceSchema,
});
export type Loaded = z.infer<typeof LoadedSchema>;
export type LoadedSource = z.infer<typeof SourceSchema>;

export const ok = (value: unknown, ...gaps: readonly Fields[]): Fields => ({ ok: true, value, gaps });
export const down = (...gaps: readonly Fields[]): Fields => ({ ok: false, gaps });
export const TERMINALS_GAP: Fields = { source: "terminals", projectId: null, githubReason: null };
export const JOURNAL_GAP: Fields = { source: "journal", projectId: null, githubReason: null };
export const INBOX_GAP: Fields = { source: "inbox", projectId: null, githubReason: null };
export const githubGap = (githubReason: unknown, projectId = PROJECT): Fields => ({ source: "github", projectId, githubReason });

const ItemsSchema = z.array(z.looseObject({ projectId: z.string(), number: z.number().optional() }));
/** 来源里的各条；整个断了就是没有。 */
export const itemsOf = (source: LoadedSource): z.infer<typeof ItemsSchema> => ItemsSchema.parse(source.value ?? []);
export const numbersOf = (source: LoadedSource, projectId = PROJECT): unknown[] =>
  itemsOf(source).filter((item) => item.projectId === projectId).map((item) => item.number).toSorted((left, right) => Number(left) - Number(right));
export const infoOf = (loaded: Loaded, number: number, projectId = PROJECT): Fields | undefined =>
  itemsOf(loaded.issueInfo).find((item) => item.number === number && item.projectId === projectId);

export interface FakeAgent {
  readonly id: string;
  readonly name?: string;
  readonly projectId?: string;
  readonly status?: AgentSummary["status"];
  readonly waitingKind?: "answer" | "approval" | "login";
  readonly statusSince?: string;
  readonly role?: string;
  readonly groupId?: string;
  readonly createdMs?: number;
}

interface FakeProject {
  readonly id: string;
  readonly name: string;
}

interface FakeMachine {
  readonly code: string;
  readonly name: string;
  readonly state: "connected" | "unreachable";
}

export interface FakeGroup {
  readonly groupId: string;
  readonly issueNumber: number;
  readonly projectId?: string;
  readonly issueQueue?: readonly number[];
  readonly completedIssues?: readonly number[];
  readonly lead?: string;
  readonly members?: readonly string[];
}

let entryCount = 0;
function draftOf(kind: JournalEntry["kind"], issue: number, at: string | null): JournalEntryDraft {
  entryCount += 1;
  return {
    kind, id: `entry-${String(entryCount)}`, occurredAt: at, precision: at === null ? "unknown" : "exact", source: "live", projectId: PROJECT,
    repo: "acme/widgets", groupId: "wg-101-abc123", issue, role: null, isLead: null, step: null, terminalId: null, agent: null, model: null,
    reportKind: null, prNumber: null, commit: null, note: null,
  };
}

export class OverviewWorld {
  nowMs = START_MS;
  connected = true;
  githubRefreshSeconds = 60;
  mergedHours = 24;
  agents: readonly FakeAgent[] = [];
  projects: readonly FakeProject[] = [{ id: PROJECT, name: "widgets" }];
  machines: readonly FakeMachine[] = [];
  /** AI 的编号对上它问的话；有几条的从早到晚写。 */
  questions: Readonly<Record<string, string | readonly string[]>> = {};
  /** AI 的编号对上它的批准卡。 */
  approvals: Readonly<Record<string, {
    readonly summary: string | null;
    readonly source?: "hook" | "observed";
    readonly answerableOnBoard?: boolean;
    readonly toolName?: string;
    readonly inputPreview?: string;
  }>> = {};
  /** 出错的那一处；写了就抛。 */
  boardError: Error | null = null;
  questionsError: Error | null = null;
  readonly docErrors = new Map<string, Error>();
  /** 项目对上仓库地址；没写的是 null。 */
  remotes: Readonly<Record<string, string | null | Error>> = { [PROJECT]: REMOTE, [OTHER_PROJECT]: OTHER_REMOTE };
  readonly github = new FakeGithub();
  readonly logged: unknown[][] = [];
  readonly core = new FakeWorkGroupCore("/srv/work");
  store: StoragePort = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });

  setGroups(groups: readonly FakeGroup[]): void {
    this.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: groups.map((group) => group.groupId) });
    for (const { groupId, issueNumber, projectId = PROJECT, issueQueue = [], completedIssues = [], lead = "m1:t_nobody", members = [] } of groups) {
      this.core.writeDocDirect(workGroupRosterDocName(groupId), {
        groupId, projectId, issueNumber, issueQueue, completedIssues, leadTerminalId: lead, configVersion: "a".repeat(64), createdAt: ago(5 * HOUR_MS),
        members: members.map((terminalId) => ({ terminalId, address: terminalId, role: "worker", deliveredReportSeq: 0 })),
      });
    }
  }

  record(kind: JournalEntry["kind"], issue: number, at: string | null, fields: Partial<JournalEntry> = {}): void {
    getWorkJournal(this.store).insert({ ...draftOf(kind, issue, at), recordedAt: at ?? ago(HOUR_MS), ...fields });
  }

  /** 流水账里有一笔没记上。 */
  leaveUnrecorded(issue: number): void {
    getJournalMemory(this.store).pending.set(String(issue), draftOf("mistake", issue, ago(HOUR_MS)));
  }

  /** 流水账里有一张正在写代码的单：别的来源就算提到它了。 */
  startWork(issue: number, projectId = PROJECT): void {
    this.record("role_started", issue, ago(2 * HOUR_MS), { step: "implement", terminalId: "m1:t_worker", projectId });
  }

  /** 建一份取数；连着 `load()` 几次用的是同一份缓存。 */
  async open(): Promise<{ load(): Promise<Loaded> }> {
    const module: unknown = await import(SOURCES_MODULE);
    const create: unknown = Reflect.get(Object(module), "createWorkOverviewSources");
    if (typeof create !== "function") throw new Error(`${SOURCES_MODULE} has no createWorkOverviewSources export`);
    const sources: unknown = Reflect.apply(create, undefined, [this.deps()]);
    const load: unknown = Reflect.get(Object(sources), "load");
    if (typeof load !== "function") throw new Error("createWorkOverviewSources() must return { load }");
    return { load: async () => LoadedSchema.parse(await Reflect.apply(load, sources, [])) };
  }

  async load(): Promise<Loaded> {
    return (await this.open()).load();
  }

  private deps(): Fields {
    const log = (...args: readonly unknown[]): void => { this.logged.push([...args]); };
    return {
      store: this.store, now: () => new Date(this.nowMs),
      githubRefreshSeconds: this.githubRefreshSeconds, mergedHours: this.mergedHours,
      githubCli: { readJson: this.github.readJson, readApi: this.github.readApi, dispose: () => undefined },
      logger: { debug: log, info: log, warn: log, error: log, operation: log, sanitizeText: (text: string) => text },
      projectResolver: { lookupRemoteRepo: (projectId: string) => this.lookupRemote(projectId) },
      questionService: { listQuestions: () => this.listQuestions() },
      boardService: {
        listAgents: () => this.listAgents(),
        listMachineStates: () => this.machines.map((machine) => this.machineInfo(machine)),
        getMachineLabel: (code: string) => this.machines.find((machine) => machine.code === code)?.name ?? null,
        getAgentRuntime: (id: string) => this.runtimeOf(id),
        getLocalCoreId: () => "hub-core-id",
      },
      herdrClient: {
        ...this.core.client,
        isConnected: () => this.connected,
        listTerminals: () => Promise.resolve({ terminals: this.agents.map((agent) => this.terminalOf(agent)), hidden_finished: 0, machines: this.machineViews() }),
        listMachines: () => Promise.resolve(this.machineViews()),
        getDoc: ({ name }: { readonly name: string }) => {
          const error = this.connected ? this.docErrors.get(name) : new Error("not connected");
          return error === undefined ? Promise.resolve(this.core.readDoc(name)) : Promise.reject(error);
        },
      },
    };
  }

  private lookupRemote(projectId: string): Promise<string | null> {
    const remote = this.remotes[projectId] ?? null;
    return remote instanceof Error ? Promise.reject(remote) : Promise.resolve(remote);
  }

  private machineInfo({ code, name, state }: FakeMachine): Fields {
    return { machineCode: code, hcMachineName: name, hcMachineId: `${name}-core-id`, hcSession: "main", host: `${name}.invalid`, target: "ssh", state };
  }

  private machineViews(): Fields[] {
    return this.machines.map(({ name, state }) => ({ name, state, target: "ssh", id: `${name}-core-id`, host: `${name}.invalid`, session: null, version: "0.1.23" }));
  }

  private machineOf(agent: FakeAgent): FakeMachine | undefined {
    return this.machines.find((machine) => agent.id.startsWith(`${machine.code}:`));
  }

  private terminalOf(agent: FakeAgent): Fields {
    const [, local = ""] = agent.id.split(":");
    const machine = this.machineOf(agent);
    const crashed = agent.status === "error";
    return {
      address: machine === undefined ? local : `${machine.name}/${local}`, name: agent.name ?? local, parent: null, argv: ["claude"], cwd: "/srv/work",
      labels: { ...(agent.role === undefined ? {} : { "orca.role": agent.role }), ...(agent.groupId === undefined ? {} : { group: agent.groupId }) },
      state: crashed ? "finished" : "live", created_ms: agent.createdMs ?? START_MS - 5 * HOUR_MS, title: "", turn: 1, reported: true,
    };
  }

  private summaryOf(agent: FakeAgent): Fields {
    const machine = this.machineOf(agent);
    const status = agent.status ?? "waiting";
    return {
      id: agent.id, terminalId: agent.id, machineCode: agent.id.split(":")[0], machineLabel: machine?.name ?? null,
      projectId: agent.projectId ?? PROJECT, name: agent.name ?? "helper", parentTerminalId: null, roleLabel: agent.role ?? null, groupLabel: agent.groupId ?? null,
      provider: "claude_code", status, waitingKind: status === "waiting" ? agent.waitingKind ?? "answer" : null,
      statusSince: agent.statusSince ?? ago(HOUR_MS), activity: null, turnSeq: 1, ...(machine?.state === "unreachable" ? { machineReachable: false } : {}),
    };
  }

  private listAgents(): ListAgentsOutput {
    if (this.boardError !== null) throw this.boardError;
    const plain = (projectId: string): Fields => ({
      id: `m1:t_shell-${projectId.slice(-4)}`, machineCode: "m1", machineLabel: null, projectId, name: "shell", parentTerminalId: null, roleLabel: null,
      groupLabel: null, title: null, command: null, startedAt: ago(5 * HOUR_MS),
    });
    return ListAgentsOutputSchema.parse({
      serverTime: new Date(this.nowMs).toISOString(), latestSeq: 1,
      projects: this.projects.map(({ id, name }) => {
        const agents = this.agents.filter((agent) => (agent.projectId ?? PROJECT) === id).map((agent) => this.summaryOf(agent));
        const [kind, machineCode = null] = id.startsWith("local:") ? id.split(":") : ["remote_repo"];
        return { kind, id, machineCode, name, agents, ...(agents.length === 0 ? { terminals: [plain(id)] } : {}) };
      }),
    });
  }

  private runtimeOf(id: string): Fields | null {
    const agent = this.agents.find((candidate) => candidate.id === id);
    if (agent === undefined) return null;
    const terminal = this.terminalOf(agent);
    const name = this.projects.find((project) => project.id === (agent.projectId ?? PROJECT))?.name ?? "";
    return {
      summary: this.summaryOf(agent), project: { kind: "remote_repo", id: agent.projectId ?? PROJECT, machineCode: null, name }, terminal,
      hcAddress: terminal["address"], machineInfo: { machineCode: id.split(":")[0], hcMachineName: this.machineOf(agent)?.name ?? null, machineConnected: true },
    };
  }

  private listQuestions(): Promise<unknown> {
    if (this.questionsError !== null) return Promise.reject(this.questionsError);
    const asked = Object.entries(this.questions).flatMap(([agentId, texts]) =>
      [texts].flat().map((question, index) => ({ agentId, question, askedAt: ago(HOUR_MS - index * MINUTE_MS) })));
    // 真的提问服务也是从早到晚给。
    const askItems = asked.toSorted((left, right) => left.askedAt.localeCompare(right.askedAt)).map(({ agentId, question, askedAt }, index) => ({
      id: `q:${String(index + 1).padStart(24, "0")}`, questionNumber: index + 1, source: "hook" as const, answerableOnBoard: true, kind: "ask_user" as const, agentId,
      agentName: null, provider: "claude_code" as const, machineCode: agentId.split(":")[0], machineLabel: null, projectId: PROJECT, projectName: "widgets",
      isWorkerRole: false, askedAt, askUser: { items: [{ question, options: [] }] },
    }));
    const approvalItems = Object.entries(this.approvals).map(([agentId, spec], offset) => {
      const seq = askItems.length + offset + 1;
      const source = spec.source ?? "observed";
      return {
        id: `q:obs_${String(seq).padStart(20, "0")}`, questionNumber: seq, source,
        answerableOnBoard: spec.answerableOnBoard ?? (source !== "observed"), kind: "approval" as const, agentId,
        agentName: null, provider: "claude_code" as const, machineCode: agentId.split(":")[0], machineLabel: null, projectId: PROJECT, projectName: "widgets",
        isWorkerRole: false, askedAt: ago(HOUR_MS),
        approval: { toolName: spec.toolName ?? "Bash", summary: spec.summary, command: null, inputPreview: spec.inputPreview ?? null, suggestions: [] },
      };
    });
    const questions = [...askItems, ...approvalItems];
    return Promise.resolve(ListQuestionsOutputSchema.parse({ serverTime: ago(0), totalCount: questions.length, questions, groups: [] }));
  }
}

export function worldWith(...issues: readonly FakeIssue[]): OverviewWorld {
  const world = new OverviewWorld();
  world.github.setIssues(issues);
  return world;
}
