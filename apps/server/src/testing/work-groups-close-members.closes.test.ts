// 验收测试：单子合入以后，先关掉只做这张单的人，再收它的工作目录。
// 每条先看不该关的还活着、目录还在，再看该关的关了没有；关终端的命令按终端号逐个核。
// 夹具见 work-groups-close-members-test-fixture.ts。
import { afterEach, describe, expect, it } from "vitest";
import type { FakeTree } from "./work-groups-close-members-git-test-fixture.ts";
import { CloseScene, LEAD, NEXT_TICKET, TICKET } from "./work-groups-close-members-test-fixture.ts";

const scenes: CloseScene[] = [];
afterEach(async () => {
  for (const scene of scenes.splice(0)) await scene.close();
});

const DONE_TASK = { state: "done", app: "claude-code", title: "pnpm test" } as const;

/** 101 的工人、验收、审查三个人（t11、t12、t13），做 102 的工人（t14），别的组里也挂着 101 的人（t15）。 */
async function openTeam(): Promise<{ readonly scene: CloseScene; readonly done: FakeTree; readonly next: FakeTree }> {
  const scene = new CloseScene();
  scenes.push(scene);
  const done = scene.tree("101-done");
  const next = scene.tree("102-next", { ticket: NEXT_TICKET, merged: false });
  await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET, cwd: done.path });
  await scene.member("m1:t12", { labelTicket: TICKET, cwd: `${done.path}/apps`, role: "verifier" });
  await scene.member("m1:t13", { stagedTicket: TICKET, cwd: done.path, role: "reviewer" });
  await scene.member("m1:t14", { labelTicket: NEXT_TICKET, stagedTicket: NEXT_TICKET, cwd: next.path });
  await scene.member("m1:t15", { labelTicket: TICKET, cwd: "/srv/elsewhere", group: "wg-101-other1", unlisted: true });
  // 后台任务都结束了的，照样算没有后台活。
  scene.setFacts("m1:t11", { status: { state: "done", app: "claude-code" }, records: { b1a2c3d4e: DONE_TASK } });
  await scene.open();
  return { scene, done, next };
}

const BYSTANDERS = ["t1", "t14", "t15"];
/** 关终端和收工作目录的命令；成员自己的投放目录什么时候清不管。 */
const closingSteps = (scene: CloseScene): readonly string[] => scene.steps.filter((step) => !step.startsWith("rm -rf"));

describe("标准：单子合入，只做这张单的人都关掉，目录收掉；负责人和做别的单的人不动", () => {
  it("工人、验收、审查都关，先关人后收目录；负责人、做 102 的人、别的组里也挂 101 的人还活着", async () => {
    const { scene, done, next } = await openTeam();

    await scene.finishTicket();

    expect(await scene.live(), "负责人、做别的单的、别的组的都不许关").toEqual(expect.arrayContaining(BYSTANDERS));
    expect(next.exists, "102 的目录不许动").toBe(true);
    expect([...scene.closed()].sort(), "关终端的命令只许发给这三个").toEqual(["t11", "t12", "t13"]);
    expect(await scene.live()).toEqual(BYSTANDERS);
    expect(done.exists, "人都关了，目录就该收掉").toBe(false);
    const removedAt = scene.steps.findIndex((step) => step.includes("worktree remove") && step.includes(done.path));
    const lastKill = Math.max(...["t11", "t12", "t13"].map((address) => scene.steps.indexOf(`kill ${address}`)));
    expect(removedAt, `先关人，后收目录：${JSON.stringify(scene.steps)}`).toBeGreaterThan(lastKill);
  });

  it("花名册里就算登记了负责人自己，也不关他；同一张单的工人照关", async () => {
    const scene = new CloseScene();
    scenes.push(scene);
    const tree = scene.tree("101-with-lead");
    await scene.member(LEAD, { labelTicket: TICKET, stagedTicket: TICKET, cwd: "/srv/home", role: "lead" });
    await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET, cwd: tree.path });
    await scene.open();

    await scene.finishTicket();
    await scene.patrol();

    expect(await scene.live(), "负责人任何时候都不关").toEqual(["t1"]);
    expect(scene.closed()).toEqual(["t11"]);
  });

  it("人在远端机器上：关的是那台机器上的终端，本机同号的别人不动", async () => {
    const scene = new CloseScene();
    scenes.push(scene);
    const tree = scene.tree("101-remote", { remote: true });
    const next = scene.tree("102-local", { ticket: NEXT_TICKET, merged: false });
    await scene.member("m2:t21", { labelTicket: TICKET, stagedTicket: TICKET, cwd: tree.path });
    await scene.member("m1:t21", { labelTicket: NEXT_TICKET, stagedTicket: NEXT_TICKET, cwd: next.path });
    await scene.open();

    await scene.finishTicket();

    expect(await scene.live(), "本机同号的是别人").toEqual(["t1", "t21"]);
    expect(scene.closed()).toEqual(["box2/t21"]);
    expect({ remote: tree.exists, local: next.exists }).toEqual({ remote: false, local: true });
  });
});

describe("标准：后台重启、同一张单收两遍，不多关、不报错", () => {
  it("收完再巡检一轮、重启后再巡检一轮：没有新的关终端命令，收件箱不多写，没有告警", async () => {
    const { scene, done } = await openTeam();
    await scene.finishTicket();
    expect(scene.closed()).toHaveLength(3);
    const before = { steps: closingSteps(scene), entries: scene.entries().length };
    scene.logs.length = 0;

    await scene.patrol();
    await scene.restart();
    await scene.patrol();

    expect(await scene.live(), "做 102 的人没合入、闲着，也不许被巡检关掉").toEqual(BYSTANDERS);
    expect(done.exists).toBe(false);
    expect({ steps: closingSteps(scene), entries: scene.entries().length }).toEqual(before);
    expect(scene.notices("m1:t14"), "102 还在做，不用说他").toEqual([]);
    expect(scene.logs.filter((log) => log.level !== "info")).toEqual([]);
  });

  it("关掉第一个人以后后台断了：重启后接着关剩下的，再收目录；别人没被关", async () => {
    const { scene, done } = await openTeam();
    scene.loseLinkAfterKills = 1;
    await scene.finishTicket();
    expect(scene.closed(), "前提：只来得及关一个").toHaveLength(1);
    expect(done.exists, "人没关完，目录不许收").toBe(true);

    await scene.restart();
    scene.logs.length = 0;
    await scene.patrol();

    expect(await scene.live()).toEqual(BYSTANDERS);
    expect([...scene.closed()].sort()).toEqual(["t11", "t12", "t13"]);
    expect(done.exists).toBe(false);
    expect(scene.logs.filter((log) => log.level !== "info")).toEqual([]);
  });
});
