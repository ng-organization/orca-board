import { AgentIdSchema, WorkGroupDocGroupIdSchema } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { HerdrTerminalSchema, type HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { closeIssueMembers, type CloseMembersPorts, type ClosableMember, type ClosableRoster } from "./work-group-close-members.ts";
import type { TreeProblem } from "./work-group-close-tree-check.ts";
import { describeClosedIssue, describeKeptMember } from "./work-group-close-wording.ts";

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
      readLiveView: () => (this.listing ? Promise.resolve({ terminals: [...this.terminals.values()], machineCtx: LOOKUP }) : Promise.reject(new Error("connection lost"))),
      checkTree: () => { this.step("check"); return Promise.resolve(this.problem); },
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
  it("记完以后他又开始干活：撤掉记录，告诉负责人", async () => {
    const world = new World(terminal("t11"));
    world.onStep = (step) => { if (step === "save t11") world.terminals.set("t11", terminal("t11", { status: { state: "working" } })); };
    expect(await world.close([member("t11")])).toEqual({ closed: [], keepTrees: true });
    expect(actions(world)).toEqual(["check", "save t11", "drop t11", "tell t11 working"]);
    expect(world.saved.size).toBe(0);
  });

  it("记完以后他改挂了别的单：撤掉记录，不关", async () => {
    const world = new World(terminal("t11"));
    world.onStep = (step) => { if (step === "save t11") world.terminals.set("t11", terminal("t11", { labels: { group: GROUP, "orca.ticket": "102" } })); };
    expect(await world.close([member("t11")])).toEqual({ closed: [], keepTrees: true });
    expect(actions(world)).toEqual(["check", "save t11", "drop t11"]);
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

  it("他的机器连不上：不关，目录留着", async () => {
    const world = new World();
    const remote = { machineCode: "m2", dirPath: "/tmp/stage", agentId: REMOTE_WORKER, issueNumber: 101 };
    expect(await world.close([member("t11", { terminalId: "m2:t11", address: "box2/t11", agentId: REMOTE_WORKER })], { pendingCleanupDirs: [remote] })).toEqual({ closed: [], keepTrees: true });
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
