import { AgentIdSchema, WORK_GROUPS_INDEX_DOC_NAME, WorkGroupDocGroupIdSchema, WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { HerdrTerminalSchema, type HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { CloseScene, GROUP_ID, LEAD, TICKET } from "../testing/work-groups-close-members-test-fixture.ts";
import { closeIssueMembers, type CloseMembersPorts, type ClosableMember, type ClosableRoster } from "./work-group-close-members.ts";
import type { TreeProblem } from "./work-group-close-tree-check.ts";
import { describeClosedIssue, describeKeptMember } from "./work-group-close-wording.ts";
import type { MemberBusy } from "./work-group-member-activity.ts";
import { dropStaleEntries } from "./work-group-reap-queue.ts";

const GROUP = WorkGroupDocGroupIdSchema.parse("wg-101-unit01");
const [WORKER, REMOTE_WORKER] = [AgentIdSchema.parse("m1:t11"), AgentIdSchema.parse("m2:t11")];
const TREE = { machineCode: "m1", branch: "feat/101", repoPath: "/srv/repo", worktreePath: "/srv/wt/101", issueNumber: 101 };
const LOOKUP = { byCode: new Map(), byName: new Map() };
const DIRTY: TreeProblem = { kind: "dirty", text: "it has uncommitted changes", mergeProven: true };

const terminal = (address: string, extra: Partial<HerdrTerminal> = {}): HerdrTerminal =>
  HerdrTerminalSchema.parse({ address, cwd: "/srv/wt/101", state: "live", created_ms: 0, status: { state: "idle" }, labels: { group: GROUP, "orca.ticket": "101" }, ...extra });
const member = (id: string, extra: Partial<ClosableMember> = {}): ClosableMember => ({ terminalId: `m1:${id}`, address: id, role: "worker", deliveredReportSeq: 0, ...extra });

/** 按先后记下动过的手；`onStep` 能在某一步之后改世界。 */
class World {
  readonly steps: string[] = [];
  readonly terminals = new Map<string, HerdrTerminal>();
  readonly saved = new Set<string>();
  problem: TreeProblem | null = null;
  listing = true;
  onStep: (step: string) => void = () => undefined;
  refuseSave: "throw" | "gone" | null = null;
  stopFails: string | null = null;
  hold: MemberBusy["kind"] | "unreadable" | null = null;
  /** 核那些慢东西的半路上发生的事。 */
  duringHold: () => void = () => undefined;
  duringList: () => void = () => undefined;
  starting = false;

  constructor(...terminals: readonly HerdrTerminal[]) {
    for (const item of terminals) this.terminals.set(item.address, item);
  }

  private step(text: string): void {
    this.steps.push(text);
    this.onStep(text);
  }

  private ports(): CloseMembersPorts {
    const note = (event: string, fields: Readonly<Record<string, unknown>> = {}): void => { this.steps.push(`log ${JSON.stringify({ event, ...fields })}`); };
    return {
      isStarting: () => this.starting,
      readLiveView: () => (this.duringList(), this.listing ? Promise.resolve({ terminals: [...this.terminals.values()], machineCtx: LOOKUP }) : Promise.reject(new Error("connection lost"))),
      checkTree: () => { this.step("check"); return Promise.resolve(this.problem); },
      findHold: () => {
        this.duringHold();
        if (this.hold === "unreadable") return Promise.reject(new Error("doc.get failed"));
        return Promise.resolve(this.hold === null ? null : { kind: this.hold, text: "held" });
      },
      findSessionId: () => Promise.reject(new Error("no locator")),
      saveRecord: ({ address }) => {
        if (this.refuseSave === "throw") return Promise.reject(new Error("disk full"));
        if (this.refuseSave === "gone") return Promise.resolve(false);
        this.saved.add(address);
        this.step(`save ${address}`);
        return Promise.resolve(true);
      },
      dropRecord: ({ address }) => { this.saved.delete(address); this.step(`drop ${address}`); return Promise.resolve(); },
      stopTerminal: (address) => {
        if (this.stopFails === address) return Promise.reject(new Error("kill failed"));
        this.terminals.delete(address);
        this.step(`stop ${address}`);
        return Promise.resolve();
      },
      tellTree: ({ branch }, problem) => { this.step(`tell ${branch} ${problem.kind}`); return Promise.resolve(); },
      tellMember: (kept) => { this.step(`tell ${kept.member.address} ${kept.kind}`); return Promise.resolve(); },
      logger: { ...createNoopLogger(), info: note, warn: note }, nowIso: "2026-12-23T00:00:00.000Z",
    };
  }

  async close(members: readonly ClosableMember[], extra: Partial<ClosableRoster> = {}, trees = [TREE]) {
    const roster: ClosableRoster = { groupId: GROUP, leadTerminalId: "m1:t1", pendingCleanupDirs: [], members, ...extra };
    const result = await closeIssueMembers(this.ports(), { roster, issueNumber: 101, trees });
    return { closed: result.closed.map((item) => item.address), keepTrees: result.keepTrees };
  }
}
const actions = (world: World): readonly string[] => world.steps.filter((step) => !step.startsWith("log "));

describe("先核目录、再看人，先记后关 (#1380)", () => {
  it("都过了：每个人先记后关，目录可以收", async () => {
    const world = new World(terminal("t11"), terminal("t12"));
    expect(await world.close([member("t11"), member("t12")])).toEqual({ closed: ["t11", "t12"], keepTrees: false });
    expect(actions(world)).toEqual(["check", "save t11", "stop t11", "save t12", "stop t12"]);
  });

  it("目录没过：说目录的原因，人一个都不碰", async () => {
    const world = new World(terminal("t11", { status: { state: "working" } }));
    world.problem = DIRTY;
    expect(await world.close([member("t11")])).toEqual({ closed: [], keepTrees: true });
    expect(actions(world)).toEqual(["check", "tell feat/101 dirty"]);
  });

  it("一个人在忙：只留他和目录，别的闲人照关", async () => {
    const world = new World(terminal("t11", { status: { state: "working" } }), terminal("t12"));
    expect(await world.close([member("t11"), member("t12")])).toEqual({ closed: ["t12"], keepTrees: true });
    expect(actions(world)).toEqual(["check", "tell t11 working", "save t12", "stop t12"]);
  });

  it("没有登记的目录，证明不了合入：不关", async () => {
    const world = new World(terminal("t11"));
    expect(await world.close([member("t11")], {}, [])).toEqual({ closed: [], keepTrees: true });
    expect(actions(world)).toEqual([]);
  });

  it("这张单没有人、目录里也没有人：不核目录，照旧交给收目录那一步", async () => {
    const world = new World(terminal("t11", { cwd: "/srv/other", labels: { group: GROUP, "orca.ticket": "102" } }));
    expect(await world.close([member("t11")])).toEqual({ closed: [], keepTrees: false });
    expect(actions(world)).toEqual([]);
  });
});

describe("动手前情况变了就不关 (#1380)", () => {
  const becomes = (address: string, now: HerdrTerminal) => (world: World): void => { world.terminals.set(address, now); };
  const startingAround = (before: boolean, after: boolean) => (world: World): void => { world.starting = before; world.duringList = () => { world.starting = after; }; };
  const working = becomes("t11", terminal("t11", { status: { state: "working" } }));

  it.each([
    { when: "记完以后他又开始干活", at: "record", change: working, told: ["tell t11 working"] },
    { when: "记完以后、核别的东西的半路上他开始干活", at: "hold", change: working, told: ["tell t11 working"] },
    { when: "记完以后、核别的东西的半路上他起了子终端", at: "hold", change: becomes("t20", terminal("t20", { parent: "t11" })), told: ["tell t11 child_terminals"] },
    { when: "记完以后他改挂了别的单", at: "record", change: becomes("t11", terminal("t11", { labels: { group: GROUP, "orca.ticket": "102" } })), told: [] },
    { when: "取最后那份名单之前在起、取回来时起完了", at: "hold", change: startingAround(true, false), told: [] },
    { when: "取最后那份名单的路上才开始起", at: "hold", change: startingAround(false, true), told: [] },
  ])("$when：撤掉记录，不关", async ({ at, change, told }) => {
    const world = new World(terminal("t11"));
    const happen = (): void => { if (world.saved.has("t11")) change(world); };
    if (at === "hold") world.duringHold = happen;
    else world.onStep = happen;
    expect(await world.close([member("t11")])).toEqual({ closed: [], keepTrees: true });
    expect(actions(world)).toEqual(["check", "save t11", "drop t11", ...told]);
    expect(world.saved.size).toBe(0);
  });

  it.each(["check", "save t11"])("「%s」之后名单取不到：不关，也不打扰负责人", async (at) => {
    const world = new World(terminal("t11"));
    world.onStep = (step) => { if (step === at) world.listing = false; };
    expect(await world.close([member("t11")])).toEqual({ closed: [], keepTrees: true });
    expect(actions(world).filter((step) => /^(?:stop|tell)/u.test(step))).toEqual([]);
  });

  it.each(["throw", "gone"] as const)("记不进花名册（%s）：不关", async (refuse) => {
    const world = new World(terminal("t11"));
    world.refuseSave = refuse;
    expect(await world.close([member("t11")])).toEqual({ closed: [], keepTrees: true });
    expect(actions(world)).toEqual(["check"]);
  });

  it("关一个人失败：别人照关，目录留着", async () => {
    const world = new World(terminal("t11"), terminal("t12"));
    world.stopFails = "t11";
    expect(await world.close([member("t11"), member("t12")])).toEqual({ closed: ["t12"], keepTrees: true });
  });

  it("上一轮记完没关成：不重复记，接着关", async () => {
    const world = new World(terminal("t11"));
    const closed = { closedAt: "2026-12-22T00:00:00.000Z", issueNumber: 101, aiProgram: null, model: null, effort: null, sessionId: null, launchArgs: [], cwd: "/srv" };
    expect(await world.close([member("t11", { closed })])).toEqual({ closed: ["t11"], keepTrees: false });
    expect(actions(world)).toEqual(["check", "stop t11"]);
  });
});

describe("状态之外拦住他的 (#1380)", () => {
  it.each([{ hold: "leads_other_group", told: ["check", "tell t11 leads_other_group"] }, { hold: "unreadable", told: ["check"] }] as const)("$hold：不关", async ({ hold, told }) => {
    const world = new World(terminal("t11"));
    world.hold = hold;
    expect(await world.close([member("t11")])).toEqual({ closed: [], keepTrees: true });
    expect(actions(world)).toEqual(told);
  });

  it("父子两个都闲着：先关子的，一轮关完", async () => {
    const world = new World(terminal("t11"), terminal("t12", { parent: "t11" }));
    await world.close([member("t11"), member("t12")]);
    expect(actions(world).filter((step) => step.startsWith("stop "))).toEqual(["stop t12", "stop t11"]);
  });
});

describe("谁不许关 (#1380)", () => {
  const dir = (issueNumber: number) => ({ machineCode: "m1", dirPath: "/tmp/stage", agentId: WORKER, issueNumber });
  it.each([
    { who: "负责人", terminal: terminal("t11"), roster: { leadTerminalId: "m1:t11" } },
    { who: "标签说别的单", terminal: terminal("t11", { labels: { group: GROUP, "orca.ticket": "102" } }), roster: {} },
    { who: "投放目录说别的单", terminal: terminal("t11"), roster: { pendingCleanupDirs: [dir(102)] } },
    { who: "单号标签读不懂", terminal: terminal("t11", { labels: { group: GROUP, "orca.ticket": "101x" } }), roster: { pendingCleanupDirs: [dir(101)] } },
    { who: "什么单都没挂", terminal: terminal("t11", { labels: { group: GROUP } }), roster: {} },
    { who: "终端是别的组的", terminal: terminal("t11", { labels: { group: "wg-9-other1", "orca.ticket": "101" } }), roster: {} },
  ])("$who", async ({ terminal: only, roster }) => {
    const world = new World(only);
    await world.close([member("t11", { agentId: WORKER })], roster);
    expect(actions(world).filter((step) => step !== "check")).toEqual([]);
  });

  it("只有投放目录说是这张单：照关", async () => {
    const world = new World(terminal("t11", { labels: { group: GROUP } }));
    expect(await world.close([member("t11", { agentId: WORKER })], { pendingCleanupDirs: [dir(101)] })).toEqual({ closed: ["t11"], keepTrees: false });
  });

  const away = member("t11", { terminalId: "m2:t11", address: "box2/t11", agentId: REMOTE_WORKER });
  it.each([
    { when: "要等的人机器连不上、目录都过", members: [away], problem: null, keepTrees: true },
    { when: "要等的人机器连不上、目录没过", members: [away], problem: DIRTY, keepTrees: true },
    { when: "没有要关要等的人、里面待着别的终端、目录没过", members: [], problem: DIRTY, keepTrees: false },
  ])("$when：不关，整单留不留目录要对", async ({ members, problem, keepTrees }) => {
    const world = new World(terminal("t90", { labels: {} }));
    world.problem = problem;
    expect(await world.close(members, { pendingCleanupDirs: [{ ...dir(101), agentId: REMOTE_WORKER }] })).toEqual({ closed: [], keepTrees });
  });
});

describe("怎么说 (#1380)", () => {
  it("点名是谁、哪张单、哪一样；关成了写明收了什么", () => {
    expect(describeKeptMember({ member: member("t11"), issueNumber: 101, kind: "working", text: "it is still working" })).toBe("Kept m1:t11 (worker) on #101 open: it is still working");
    const closed = { issueNumber: 101, members: [member("t11"), member("t12", { role: "verifier" })] };
    expect(describeClosedIssue({ ...closed, removedTrees: [TREE] })).toBe("Closed m1:t11 (worker), m1:t12 (verifier) after #101 was merged; removed /srv/wt/101 on m1 (branch feat/101)");
    expect(describeClosedIssue({ ...closed, removedTrees: [] })).toContain("no worktree removed yet");
  });
});

const OTHER_GROUP = "wg-102-other1";
const scenes: CloseScene[] = [];
afterEach(async () => { for (const scene of scenes.splice(0)) await scene.close(); });
const newScene = (scene = new CloseScene()): CloseScene => { scenes.push(scene); return scene; };
/** 再登记一个组，负责人是 `lead`。 */
function addOtherGroup(scene: CloseScene, lead: string): void {
  const roster = WorkGroupRosterDocSchema.parse(scene.core.readDoc(`owg-${GROUP_ID}`).value);
  scene.core.writeDocDirect(`owg-${OTHER_GROUP}`, { ...roster, groupId: OTHER_GROUP, leadTerminalId: lead, members: [], worktrees: [], pendingCleanupDirs: [] });
  scene.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP_ID, OTHER_GROUP] });
}
/** 假终端列表里改父终端。 */
const setParent = (scene: CloseScene, id: string, parent: string): void => { scene.setFacts(id, Object.assign({ argv: ["claude"] }, { parent })); };

describe("走整条回收：不许连累别人、不许丢东西 (#1380)", () => {
  it("他是别组的负责人：不关他，同单别人照关", async () => {
    const scene = newScene();
    const tree = scene.tree("101-two-hats");
    await scene.member("m1:t11", { labelTicket: TICKET, cwd: tree.path });
    await scene.member("m1:t12", { labelTicket: TICKET, cwd: tree.path });
    await scene.open();
    addOtherGroup(scene, "m1:t11");

    await scene.finishTicket();

    expect(scene.closed()).toEqual(["t12"]);
    expect(tree.exists).toBe(true);
  });

  it("他名下还有活着的子终端：不关，告诉负责人是哪个", async () => {
    const scene = newScene();
    const tree = scene.tree("101-parent");
    await scene.member("m1:t11", { labelTicket: TICKET, cwd: tree.path });
    await scene.core.addTerminal("m1:t900");
    setParent(scene, "m1:t900", "t11");
    await scene.open();

    await scene.finishTicket();

    expect(scene.closed()).toEqual([]);
    expect(scene.notices("m1:t11").map((entry) => entry.summary).join(), "点名子终端").toContain("t900");
  });

  it.each([{ what: "没提交的改动", options: { dirty: true } }, { what: "没推的提交", options: { unpushed: true } }])(
    "他待在没登记给这张单的目录里、那里有$what：不关", async ({ options }) => {
      const scene = newScene();
      const done = scene.tree("101-landed");
      const draft = scene.tree("102-draft", { ticket: 102, ...options });
      await scene.member("m1:t11", { labelTicket: TICKET, cwd: done.path });
      await scene.member("m1:t12", { labelTicket: TICKET, cwd: draft.path });
      await scene.open();

      await scene.finishTicket();

      expect(scene.closed()).toEqual(["t11"]);
      expect(scene.notices("m1:t12")).toHaveLength(1);
    });

  it("按单回收和巡检同时跑：只说一句「关成了」，不把刚收掉的目录当成没收成", async () => {
    const scene = newScene();
    const tree = scene.tree("101-raced");
    await scene.member("m1:t11", { labelTicket: TICKET, cwd: tree.path });
    await scene.open();

    await Promise.all([scene.finishTicket(), scene.patrol()]);
    await scene.patrol();

    expect(scene.entries().filter((entry) => entry.from === "orca:reap").map((entry) => entry.summary)).toEqual([expect.stringMatching(/^Closed /u)]);
    expect(scene.steps.filter((step) => step === "kill t11")).toHaveLength(1);
  });
});

describe("解散：关自己起的负责人之前也要核 (#1380)", () => {
  const managedLead = async (): Promise<CloseScene> => {
    const scene = newScene();
    await scene.open();
    await scene.core.addTerminal(LEAD, { group: GROUP_ID, "orca.role": "lead", "orca.managed": "1" });
    return scene;
  };

  it("没有别的牵连：关掉", async () => {
    const scene = await managedLead();
    await scene.disband();
    expect(await scene.live()).toEqual([]);
  });

  it("他还是别组的负责人：不关", async () => {
    const scene = await managedLead();
    addOtherGroup(scene, LEAD);
    await scene.disband();
    expect(await scene.live()).toEqual(["t1"]);
  });

  it("他名下还有活着的子终端：不关", async () => {
    const scene = await managedLead();
    await scene.core.addTerminal("m1:t900");
    setParent(scene, "m1:t900", "t1");
    await scene.disband();
    expect(await scene.live()).toEqual(["t1", "t900"]);
  });

  it("没干过活的目录里还有活终端：目录不删", async () => {
    const scene = newScene();
    const tree = scene.tree("101-visited", { untouched: true });
    await scene.core.addTerminal("m1:t50", {}, tree.path);
    await scene.open();

    await scene.disband();

    expect({ directory: tree.exists, branch: tree.branchExists }).toEqual({ directory: true, branch: true });
  });
});

describe("排队前读的组文档只减不增 (#1380)", () => {
  it("摘掉的目录不再看，成员用最新记录；新登记的人和目录不算进来", () => {
    const base = WorkGroupRosterDocSchema.parse({
      groupId: GROUP, projectId: "repo:0123456789abcdef", issueNumber: 101, issueQueue: [101], completedIssues: [], leadTerminalId: "m1:t1",
      configVersion: "0".repeat(64), createdAt: "2026-12-23T00:00:00.000Z", members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
    });
    const [gone, added] = [{ ...TREE, branch: "feat/gone" }, { ...TREE, branch: "feat/added" }];
    const seen = { ...base, members: [member("t11")], worktrees: [TREE, gone] };
    const latest = { ...base, members: [member("t11", { role: "verifier" }), member("t12")], worktrees: [TREE, added] };

    expect(dropStaleEntries(seen, latest)).toEqual({ ...base, members: [member("t11", { role: "verifier" })], worktrees: [TREE] });
  });
});
