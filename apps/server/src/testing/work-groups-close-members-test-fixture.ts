// 单子合入以后先关人、再收目录的验收夹具：纯内存，不起后台、不跑真 git、不碰真终端。
// - 组文档、终端列表、关终端命令用 #805 的 FakeWorkGroupCore，外面包一层：可以改某个终端报上来的状态和后台任务记录，
//   可以让名单取不到，可以在关掉第几个人以后断线（像后台中途死掉），每条关终端和删目录的命令按先后记进 `steps`；
// - machine.exec 由 work-groups-close-members-git-test-fixture.ts 的假 git 仓库群应答；
// - 只从工作组服务的公开入口进：负责人报 done（按单回收）、定时巡检、停掉再起。报 done 和巡检都等回收跑完才返回。
// 后台任务记录照真的 herdr-core：没有后台任务时整个 `records` 字段都不出现；有就按任务编号列，每条是 { state, app, title }，
// 任务还在跑时终端自己的状态可能已经是 done。
import {
  DEFAULT_ORCHESTRATION_LIMITS, ProjectIdSchema, WORK_GROUPS_INDEX_DOC_NAME, WorkGroupDocGroupIdSchema, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, type WorkGroupInboxEntry,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createWorkGroupService, type WorkGroupService } from "../service/work-group-service.ts";
import { FakeWorkGroupCore, toAddress } from "./work-groups-805-core-test-fixture.ts";
import { FakeRepos, type FakeTree, type TreeOptions } from "./work-groups-close-members-git-test-fixture.ts";

export const LEAD = "m1:t1";
export const TICKET = 101;
export const NEXT_TICKET = 102;
export const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-close1");
const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");
const LIMITS = { ...DEFAULT_ORCHESTRATION_LIMITS, stallMinutes: 1440, newGroupGraceSeconds: 3600, supervisorIntervalSeconds: 600 };

type TerminalFacts = Partial<Pick<HerdrTerminal, "status" | "records" | "argv">>;

export interface MemberSpec {
  /** 终端标签 orca.ticket；不给就没有这个标签。 */
  readonly labelTicket?: number;
  /** 登记的投放目录属于哪张单；不给就没登记投放目录。 */
  readonly stagedTicket?: number;
  readonly cwd: string;
  readonly role?: string;
  /** 不登记进花名册，只起终端。 */
  readonly unlisted?: boolean;
  /** 终端标签 group；默认就是这个组。 */
  readonly group?: string;
}

let sceneCount = 0;

export class CloseScene {
  readonly core = new FakeWorkGroupCore("/srv/home");
  /** 关终端（`kill t11`、`rm t11`）和删东西（`git … worktree remove …`、`git … branch -D …`、`rm -rf …`）的先后。 */
  readonly steps: string[] = [];
  /** 后台记过的 info / warn / error，每条是事件名加字段的 JSON。 */
  readonly logs: { readonly level: "info" | "warn" | "error"; readonly text: string }[] = [];
  /** true 时取终端名单一律失败。 */
  listingFails = false;
  /** 关掉这么多个人以后断线：之后发给 herdr-core 的一律失败，直到 `restart()`。 */
  loseLinkAfterKills: number | null = null;
  /** true 时写组文档（owg-）一律失败，读照常。 */
  rosterWritesFail = false;
  /** 还能成功写几次文档，写完就断线，直到 `restart()`；null 不限。 */
  docWritesLeft: number | null = null;
  /** 判过不能收的歇多久、没登记的目录要等多久（秒），起服务前设；0 是不歇、也不收没登记的。 */
  sweepGapSeconds = 0;
  /** 服务看到的时间比真的快多少毫秒。 */
  clockAheadMs = 0;
  /** 每个终端第一次收到关闭命令那一刻，组文档里已经写着的全文。 */
  readonly rosterAtKill = new Map<string, string>();
  readonly root: string;
  readonly repos: FakeRepos;
  private readonly trees: FakeTree[] = [];
  private readonly facts = new Map<string, TerminalFacts>();
  private readonly members: unknown[] = [];
  private readonly stagedDirs: unknown[] = [];
  private service: WorkGroupService | null = null;
  private stopService: (() => Promise<void>) | null = null;
  private linkLost = false;
  private seq = 0;

  constructor() {
    // 清理按仓库排队，队是整个进程共用的：每个场景用自己的路径。
    sceneCount += 1;
    this.root = `/srv/close${String(sceneCount)}`;
    this.repos = new FakeRepos(this.root, (command) => { this.steps.push(command); });
  }

  /** 登记一个工作目录，默认是 101 的、已合入、干净、都推了。 */
  tree(name: string, options: TreeOptions & { readonly ticket?: number } = {}): FakeTree {
    const { ticket = TICKET, ...rest } = options;
    const tree = this.repos.add(name, ticket, rest);
    this.trees.push(tree);
    return tree;
  }

  async member(id: string, spec: MemberSpec): Promise<void> {
    const labels = {
      group: spec.group ?? GROUP_ID, "orca.managed": "1", "orca.role": spec.role ?? "worker", "orca.name": `ai-${toAddress(id).replace("/", "-")}`,
      ...(spec.labelTicket !== undefined ? { "orca.ticket": String(spec.labelTicket) } : {}),
    };
    await this.core.addTerminal(id, labels, spec.cwd);
    if (spec.unlisted === true) return;
    const dirPath = this.stagedDir(id);
    this.members.push({ terminalId: id, address: toAddress(id), role: spec.role ?? "worker", deliveredReportSeq: 0, agentId: id, ...(spec.stagedTicket !== undefined ? { stagedDir: dirPath } : {}) });
    if (spec.stagedTicket !== undefined) this.stagedDirs.push({ machineCode: id.slice(0, id.indexOf(":")), dirPath, agentId: id, issueNumber: spec.stagedTicket });
  }

  stagedDir(id: string): string {
    return `${this.root}/stage/${id.replace(":", "-")}`;
  }

  /** 改这个终端报上来的状态、后台任务记录或启动参数；整份换掉。 */
  setFacts(id: string, facts: TerminalFacts): void {
    this.facts.set(toAddress(id), facts);
  }

  /** 把登记写进组文档，起服务。 */
  async open(): Promise<void> {
    await this.seed();
    this.boot();
  }

  /** 只把登记写进组文档，不起服务（要起真后台的用 `ports()` 自己起）。 */
  async seed(): Promise<void> {
    await this.core.addTerminal(LEAD, { group: GROUP_ID, "orca.role": "lead", "orca.ticket": String(TICKET), "orca.name": "ai-lead" });
    this.core.writeDocDirect(`owg-${GROUP_ID}`, {
      groupId: GROUP_ID, projectId: PROJECT_ID, issueNumber: TICKET, issueQueue: [TICKET, NEXT_TICKET], completedIssues: [], leadTerminalId: LEAD,
      configVersion: "0".repeat(64), createdAt: "2026-12-23T00:00:00.000Z", members: this.members, pendingCleanupDirs: this.stagedDirs, scratchDirs: [], isolatedSessions: [],
      worktrees: this.trees.map((tree) => this.repos.record(tree)),
    });
    this.core.writeDocDirect(`oin-${GROUP_ID}`, { groupId: GROUP_ID, entries: [] });
    this.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP_ID] });
  }

  /** 负责人报 done 做完 101；按单回收跑完才返回。 */
  async finishTicket(): Promise<void> {
    this.seq += 1;
    const report = { kind: "done", summary: `Done #${String(TICKET)}`, links: ["https://example.com/pull/701"], evidence: "merged", issueNumber: TICKET } as const;
    const result = await this.running().reportWorkGroup({ kind: "owner" }, { groupId: GROUP_ID, from: LEAD, seq: this.seq, report: { ...report, links: [...report.links] } });
    if (!result.ok) throw new Error(`lead done was refused: ${JSON.stringify(result)}`);
  }

  /** 跑一整轮定时巡检；之前已经在跑的也等它跑完。 */
  async patrol(): Promise<void> {
    const abort = new AbortController();
    const done = this.running().waitAllWorkGroups({ kind: "owner" }, { timeoutSeconds: 1, includeMainAhead: false }, abort.signal);
    abort.abort();
    const result = await done;
    if (!result.ok) throw new Error(`patrol failed: ${JSON.stringify(result)}`);
  }

  /** 停掉服务，接好线，再起一个全新的（空库）。 */
  async restart(): Promise<void> {
    await this.close();
    this.linkLost = false;
    this.loseLinkAfterKills = null;
    this.docWritesLeft = null;
    this.boot();
  }

  /** 用现成的终端 `lead` 给 `issueNumber` 开一个新组，返回开没开成。 */
  async startGroup(issueNumber: number, lead: string): Promise<boolean> {
    return (await this.running().startWorkGroup({ kind: "owner" }, { projectId: PROJECT_ID, issueNumber, leadTerminalId: lead })).ok;
  }

  /** 列全部组，返回组号。 */
  async listedGroups(): Promise<readonly string[]> {
    const result = await this.running().listWorkGroups({ kind: "owner" });
    if (!result.ok) throw new Error(`list failed: ${JSON.stringify(result)}`);
    return result.output.workGroups.map((group) => group.groupId);
  }

  /** 写成了组文档的那些组，给 `issueNumber` 开的；每个都把 `tree` 登记成自己的工作目录。 */
  registerInStarted(issueNumber: number, tree: FakeTree): readonly string[] {
    const names = [...this.core.docs].filter(([name, doc]) => name.startsWith(`owg-wg-${String(issueNumber)}-`) && doc.value !== null).map(([name]) => name);
    for (const name of names) {
      const roster = WorkGroupRosterDocSchema.parse(this.core.readDoc(name).value);
      this.core.writeDocDirect(name, { ...roster, worktrees: [this.repos.record(tree)] });
    }
    return names.map((name) => name.slice("owg-".length));
  }

  /** 解散整组，返回值原文。 */
  async disband(force = false): Promise<string> {
    const result = await this.running().disbandWorkGroup({ kind: "owner" }, { groupId: GROUP_ID, force });
    if (!result.ok) throw new Error(`disband failed: ${JSON.stringify(result)}`);
    return JSON.stringify(result.output);
  }

  async close(): Promise<void> {
    await this.stopService?.();
    this.service = null;
    this.stopService = null;
  }

  /** 收到过关终端命令的地址，按先后，一个只列一次。 */
  closed(): readonly string[] {
    return [...new Set([...this.core.kills, ...this.core.removes])];
  }

  async live(): Promise<readonly string[]> {
    return (await this.core.client.listTerminals(false)).terminals.map((t) => t.address).sort();
  }

  /** 组文档全文。 */
  rosterText(): string {
    return JSON.stringify(this.core.readDoc(`owg-${GROUP_ID}`).value);
  }

  entries(): readonly WorkGroupInboxEntry[] {
    return WorkGroupInboxDocSchema.parse(this.core.readDoc(`oin-${GROUP_ID}`).value).entries;
  }

  /** 收件箱里来源为 orca:reap、提到 `subject`（终端编号，或目录）的话。 */
  notices(subject: string): readonly WorkGroupInboxEntry[] {
    return this.entries().filter((entry) => entry.from === "orca:reap" && mentions(entry.summary, subject));
  }

  /** 发给负责人终端、提到 `subject` 的话。 */
  wakes(subject: string): readonly string[] {
    return this.core.sendsTo(LEAD).map((send) => send.text).filter((text) => mentions(text, subject));
  }

  private running(): WorkGroupService {
    if (this.service === null) throw new Error("scene is not open");
    return this.service;
  }

  ports(): { readonly client: HerdrClientPort; readonly dispatch: HerdrDispatchPort } {
    return { client: this.client(), dispatch: this.dispatch() };
  }

  private boot(): void {
    const record = (level: "info" | "warn" | "error") => (event: string, fields: Readonly<Record<string, unknown>> = {}): void => {
      this.logs.push({ level, text: JSON.stringify({ event, ...fields }) });
    };
    const logger = { ...createNoopLogger(), info: record("info"), operation: record("info"), warn: record("warn"), error: record("error") };
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    const common = { herdrClient: this.client(), store, logger };
    const eventBus = createBoardEventBus({ store, retentionMaxEvents: 10, retentionMaxHours: 1 });
    const projectResolver = {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "other" } as const),
      lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
    };
    const boardService = createBoardService({ ...common, projectResolver, eventBus, activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000 });
    const service = createWorkGroupService({
      ...common, boardService, herdrDispatch: this.dispatch(), configVersion: "0".repeat(64), supervisorLimits: { ...LIMITS, gcSweepGapSeconds: this.sweepGapSeconds },
      now: () => new Date(Date.now() + this.clockAheadMs),
    });
    this.service = service;
    this.stopService = async () => {
      service.close();
      await boardService.stop();
      store.close();
    };
  }

  private linked<T>(run: () => Promise<T>): Promise<T> {
    return this.linkLost ? Promise.reject(new Error("herdr-core connection lost")) : run();
  }

  private client(): HerdrClientPort {
    const base = this.core.client;
    return {
      ...base,
      listTerminals: (all) => this.linked(async () => {
        if (this.listingFails) throw new Error("terminal.list failed: connection lost");
        const listed = await base.listTerminals(all);
        return { ...listed, terminals: listed.terminals.map((t) => ({ ...t, ...this.facts.get(t.address) })) };
      }),
      // 改标签只应答、不落到终端上：负责人一直挂着 101，把他也算进「做 101 的人」就会被关掉。
      setTerminalLabels: (params) => this.linked(async () => {
        const found = (await base.listTerminals(true)).terminals.find((t) => t.address === toAddress(params.terminal));
        if (found === undefined) throw new Error(`fake core has no terminal ${params.terminal}`);
        return found;
      }),
      getDoc: (params) => this.linked(() => Promise.resolve(this.core.readDoc(params.name))),
      execOnMachine: (params) => this.linked(() => Promise.resolve(this.repos.exec(params))),
    };
  }

  private dispatch(): HerdrDispatchPort {
    const base = this.core.dispatch;
    return {
      ...base,
      sendToTerminal: (params) => this.linked(() => base.sendToTerminal(params)),
      setDoc: (params) => this.linked(() => {
        if (this.rosterWritesFail && params.name.startsWith("owg-")) return Promise.reject(new Error("doc.set failed: disk full"));
        if (this.docWritesLeft === 0) {
          this.linkLost = true;
          return Promise.reject(new Error("herdr-core connection lost"));
        }
        if (this.docWritesLeft !== null) this.docWritesLeft -= 1;
        return base.setDoc?.(params) ?? Promise.reject(new Error("fake core has no doc.set"));
      }),
      killTerminal: (params) => this.linked(async () => {
        this.steps.push(`kill ${toAddress(params.terminal)}`);
        const address = toAddress(params.terminal);
        if (!this.rosterAtKill.has(address)) this.rosterAtKill.set(address, this.rosterText());
        const killed = await (base.killTerminal?.(params) ?? Promise.reject(new Error("fake core has no terminal.kill")));
        this.linkLost = this.loseLinkAfterKills !== null && new Set(this.core.kills).size >= this.loseLinkAfterKills;
        return killed;
      }),
      removeTerminal: (params) => this.linked(() => {
        this.steps.push(`rm ${toAddress(params.terminal)}`);
        return base.removeTerminal?.(params) ?? Promise.reject(new Error("fake core has no terminal.rm"));
      }),
    };
  }
}

/** `text` 里有没有提到这个目录、这个终端（编号、地址或显示名）。 */
export function mentions(text: string, subject: string): boolean {
  if (subject.startsWith("/")) return text.includes(subject);
  const address = toAddress(subject);
  const names = [subject, address, `ai-${address.replace("/", "-")}`];
  return names.some((name) => new RegExp(`(?<![\\w/:-])${name}(?![\\w-])`, "u").test(text));
}

/** 除去路径、分支、终端名和数字后剩下的话：几种原因说得一不一样，看这个。 */
export function plainWording(text: string, scene: CloseScene): string {
  return text.replaceAll(new RegExp(`${scene.root}[\\w/.-]*`, "gu"), "").replaceAll(/\bfeat\/[\w-]+|\b(?:m\d:|ai-)?t\d+\b|\b[0-9a-f]{7,40}\b|\d+/gu, "").trim();
}
