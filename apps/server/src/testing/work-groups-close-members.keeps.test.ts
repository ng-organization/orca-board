// 验收测试：单子合入以后不该关的一个都不关，人和目录都留着；负责人收到写明是谁、哪一样没过的话，同一件事只说一次。
// 错关比漏关严重：每条先看人还活着、没收到过关终端命令、目录还在，再看话说没说。
// 夹具见 work-groups-close-members-test-fixture.ts。
import { afterEach, describe, expect, it } from "vitest";
import type { FakeTree } from "./work-groups-close-members-git-test-fixture.ts";
import { CloseScene, NEXT_TICKET, TICKET, plainWording, type MemberSpec } from "./work-groups-close-members-test-fixture.ts";

const scenes: CloseScene[] = [];
afterEach(async () => {
  for (const scene of scenes.splice(0)) await scene.close();
});

const WORKER = "m1:t11";
const IDLE = { state: "idle", app: "claude-code" } as const;
const DONE = { state: "done", app: "claude-code" } as const;
const WORKING = { state: "working", app: "claude-code" } as const;
const RUNNING_TASK = { state: "working", app: "claude-code", title: "pnpm run check" } as const;
const ENDED_TASK = { state: "done", app: "claude-code", title: "pnpm run lint" } as const;

const ON_TICKET = { labelTicket: TICKET, stagedTicket: TICKET } as const;

/** 101 已合入，一个人（t11）待在它的目录里；`mate` 为 true 时目录里还有一个同单闲着的人（t12）。 */
async function openOne(member: Partial<MemberSpec> = ON_TICKET, mate = false): Promise<{ readonly scene: CloseScene; readonly tree: FakeTree }> {
  const scene = new CloseScene();
  scenes.push(scene);
  const tree = scene.tree("101-kept");
  await scene.member(WORKER, { ...member, cwd: tree.path });
  if (mate) await scene.member("m1:t12", { ...ON_TICKET, cwd: tree.path, role: "reviewer" });
  await scene.open();
  return { scene, tree };
}

async function whatIsLeft(scene: CloseScene, tree: FakeTree): Promise<unknown> {
  return { live: await scene.live(), closed: scene.closed(), tree: tree.exists, removed: scene.steps };
}
const NOTHING_TOUCHED = { live: ["t1", "t11"], closed: [], tree: true, removed: [] };

interface Blocker {
  readonly when: string;
  readonly block: (at: { readonly scene: CloseScene; readonly tree: FakeTree }) => void;
  /** 收件箱里拿什么认这件事：人，或目录。 */
  readonly about: "member" | "tree";
}

const BLOCKERS: readonly Blocker[] = [
  { when: "终端已经 done，后台任务记录里还有一条没结束", about: "member", block: ({ scene }) => { scene.setFacts(WORKER, { status: DONE, records: { b1a2c3d4e: ENDED_TASK, b5f6g7h8i: RUNNING_TASK } }); } },
  { when: "终端自己还在干活", about: "member", block: ({ scene }) => { scene.setFacts(WORKER, { status: WORKING }); } },
  { when: "终端没有状态，查不到他在不在干活", about: "member", block: ({ scene }) => { scene.setFacts(WORKER, { status: null }); } },
  { when: "目录里有没提交的改动", about: "tree", block: ({ tree }) => { tree.dirty = true; } },
  { when: "有没推的提交", about: "tree", block: ({ tree }) => { tree.unpushed = true; } },
];

/** 认得出说的是这件事的条目：人的事要点名是谁，目录的事点名目录或人都行。 */
function noticesAbout(scene: CloseScene, tree: FakeTree, about: Blocker["about"]): readonly string[] {
  const found = [...scene.notices(WORKER), ...(about === "tree" ? scene.notices(tree.path) : [])];
  return [...new Set(found.map((entry) => entry.summary))];
}
const wakesAbout = (scene: CloseScene, tree: FakeTree, about: Blocker["about"]): number =>
  new Set([...scene.wakes(WORKER), ...(about === "tree" ? scene.wakes(tree.path) : [])]).size;

describe("标准：后台还有活、有没提交或没推的改动、查不出来 → 人和目录都留着，负责人收到是谁、哪一样", () => {
  it.each(BLOCKERS)("$when → 不关他、不收目录；同单闲着的人：目录过了照关，目录没过也留；收件箱写一条、叫醒一次，再巡检一轮不多写", async ({ block, about }) => {
    const { scene, tree } = await openOne(ON_TICKET, true);
    block({ scene, tree });

    await scene.finishTicket();
    await scene.patrol();

    const mateStays = about === "tree";
    expect(await scene.live(), "没过的人、负责人都要活着；目录没过时一个都不关").toEqual(expect.arrayContaining(mateStays ? ["t1", "t11", "t12"] : ["t1", "t11"]));
    expect({ tree: tree.exists, removed: scene.steps.filter((step) => step.includes(tree.path) || step.includes(tree.branch)) }, "目录和分支都不许动").toEqual({ tree: true, removed: [] });
    expect(scene.closed(), "目录过了、只是他没过：同单闲着的人照关").toEqual(mateStays ? [] : ["t12"]);
    expect(noticesAbout(scene, tree, about), "写明是谁、哪一样没过，只写一条").toHaveLength(1);
    expect(wakesAbout(scene, tree, about), "只叫醒一次").toBe(1);
    expect(scene.entries().filter((entry) => entry.from === "orca:reap").map((entry) => entry.kind), "看板拿 done 判做没做完").not.toContain("done");
  });

  it("五种原因说得各不相同，看得出是哪一样没过", async () => {
    const wordings: string[] = [];
    for (const { block, about } of BLOCKERS) {
      const { scene, tree } = await openOne();
      block({ scene, tree });
      await scene.finishTicket();
      expect(await whatIsLeft(scene, tree)).toEqual(NOTHING_TOUCHED);
      wordings.push(plainWording(noticesAbout(scene, tree, about).join(" "), scene));
    }
    expect(wordings).not.toContain("");
    expect(new Set(wordings).size, JSON.stringify(wordings)).toBe(BLOCKERS.length);
  });

  it("核对目录时他还闲着，核完他又开始干活 → 不关，负责人收到", async () => {
    const { scene, tree } = await openOne();
    scene.repos.onFirstGit = () => { scene.setFacts(WORKER, { status: WORKING }); };

    await scene.finishTicket();

    expect(await whatIsLeft(scene, tree), "动手前要看最新的状态").toEqual(NOTHING_TOUCHED);
    expect(scene.notices(WORKER)).toHaveLength(1);
  });

  it("核到一半终端名单取不到 → 不关、不收；取得到以后巡检接着关", async () => {
    const { scene, tree } = await openOne();
    scene.repos.onFirstGit = () => { scene.listingFails = true; };

    await scene.finishTicket();

    scene.listingFails = false;
    expect(await whatIsLeft(scene, tree), "查不到就不许关").toEqual(NOTHING_TOUCHED);
    expect(scene.notices(WORKER), "临时取不到只记日志，不通知负责人").toEqual([]);
    await scene.patrol();
    expect({ live: await scene.live(), closed: scene.closed(), tree: tree.exists }).toEqual({ live: ["t1"], closed: ["t11"], tree: false });
  });
});

describe("标准：同一个人同一个原因只说一次，后台重启不重复，原因变了再说", () => {
  it("后台有活 → 重启后再判不重复；变成自己在干活再写一条；都停了就关掉、收目录", async () => {
    const { scene, tree } = await openOne();
    scene.setFacts(WORKER, { status: DONE, records: { b5f6g7h8i: RUNNING_TASK } });
    await scene.finishTicket();
    await scene.restart();
    await scene.patrol();
    expect(await whatIsLeft(scene, tree)).toEqual(NOTHING_TOUCHED);
    expect({ notices: scene.notices(WORKER).length, wakes: scene.wakes(WORKER).length }, "重启后不重复说").toEqual({ notices: 1, wakes: 1 });

    scene.setFacts(WORKER, { status: WORKING });
    await scene.patrol();
    expect(await whatIsLeft(scene, tree)).toEqual(NOTHING_TOUCHED);
    expect({ notices: scene.notices(WORKER).length, wakes: scene.wakes(WORKER).length }, "原因变了再说一次").toEqual({ notices: 2, wakes: 2 });

    scene.setFacts(WORKER, { status: IDLE });
    await scene.patrol();
    expect({ live: await scene.live(), closed: scene.closed(), tree: tree.exists }, "都过了就接着关").toEqual({ live: ["t1"], closed: ["t11"], tree: false });
  });
});

describe("标准：挂着别的单的、认不出属于哪张单的，不关", () => {
  it.each([
    { who: "标签是 101，投放目录登记的是 102", spec: { labelTicket: TICKET, stagedTicket: NEXT_TICKET } },
    { who: "标签是 102，投放目录登记的是 101", spec: { labelTicket: NEXT_TICKET, stagedTicket: TICKET } },
    { who: "没有标签也没登记投放目录", spec: {} },
  ])("$who → 他和目录都留着；同单只挂 101 的人照关", async ({ spec }) => {
    const scene = new CloseScene();
    scenes.push(scene);
    const tree = scene.tree("101-shared");
    await scene.member(WORKER, { ...spec, cwd: tree.path });
    await scene.member("m1:t12", { labelTicket: TICKET, stagedTicket: TICKET, cwd: "/srv/elsewhere", role: "reviewer" });
    await scene.open();

    await scene.finishTicket();
    await scene.patrol();

    expect({ live: await scene.live(), tree: tree.exists }, "他还在目录里，人和目录都不许动").toEqual({ live: ["t1", "t11"], tree: true });
    expect(scene.closed()).toEqual(["t12"]);
  });

  it("认不出属于哪张单的，写进日志，点名是谁", async () => {
    const { scene, tree } = await openOne({});

    await scene.finishTicket();

    expect(await whatIsLeft(scene, tree)).toEqual(NOTHING_TOUCHED);
    const named = scene.logs.filter(({ text }) => text.includes("\"m1:t11\"") || text.includes("\"t11\""));
    expect(named.filter(({ text }) => !text.includes("live_terminal_inside")), "要有一条说他认不出属于哪张单").not.toEqual([]);
  });
});
