// 验收测试：关人之前先记花名册，记不进去就不关；关成了收件箱写一句，不叫醒负责人。
// 花名册里的字段叫什么不管：在组文档里找提到这个人、又带着启动参数的那份留底，看该有的都在不在。
// 对话编号要起后台才取得到，放在 work-groups-close-members.records.integration.test.ts。夹具见 work-groups-close-members-test-fixture.ts。
import { afterEach, describe, expect, it } from "vitest";
import { CloseScene, TICKET } from "./work-groups-close-members-test-fixture.ts";
import { FIRST_PROMPT, LAUNCH_ARGV, SECRETS, closedRecords } from "./work-groups-close-members-record-test-fixture.ts";

const scenes: CloseScene[] = [];
afterEach(async () => {
  for (const scene of scenes.splice(0)) await scene.close();
});

/** 101 已合入，工人 t11 和验收 t12 都闲着；t11 的启动参数里混着首条提示和几个假凭证。 */
async function openPair() {
  const scene = new CloseScene();
  scenes.push(scene);
  const tree = scene.tree("101-recorded");
  await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET, cwd: tree.path });
  await scene.member("m1:t12", { labelTicket: TICKET, stagedTicket: TICKET, cwd: tree.path, role: "verifier" });
  scene.setFacts("m1:t11", { argv: [...LAUNCH_ARGV] });
  await scene.open();
  return { scene, tree };
}

describe("标准：关掉的人，花名册里留着以后接得回来的那几样", () => {
  it("角色、单号、模型、思考强度、启动参数、工作目录、关的时间都在，巡检和重启以后也还在；首条提示和凭证不在", async () => {
    const { scene, tree } = await openPair();
    const startedAt = Date.now();
    await scene.finishTicket();
    await scene.patrol();
    await scene.restart();
    await scene.patrol();

    expect([...scene.closed()].sort()).toEqual(["t11", "t12"]);
    const records = closedRecords(scene.rosterText(), "m1:t11");
    expect(records, "关掉的人要有一份留底，只留一份").toHaveLength(1);
    const text = JSON.stringify(records[0]);
    for (const kept of ["worker", String(TICKET), "claude-opus-5-6", "xhigh", "--dangerously-skip-permissions", tree.path]) expect(text, `留底里要有 ${kept}`).toContain(kept);
    const times = [...text.matchAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/gu)].map(([time]) => Date.parse(time));
    expect(times.some((time) => time >= startedAt && time <= Date.now()), `要有关的时间：${text}`).toBe(true);
    for (const hidden of [FIRST_PROMPT, ...SECRETS]) expect(scene.rosterText(), "整份组文档里都不许有首条提示和凭证").not.toContain(hidden);
  });

  it("先记后关：收到关闭命令那一刻，他的留底已经写进组文档", async () => {
    const { scene } = await openPair();

    await scene.finishTicket();

    expect([...scene.rosterAtKill.keys()].sort()).toEqual(["t11", "t12"]);
    for (const id of ["m1:t11", "m1:t12"]) {
      expect(closedRecords(scene.rosterAtKill.get(id.slice(3)) ?? "null", id), `${id} 关之前就要记好`).toHaveLength(1);
    }
  });

  it("花名册写不进去 → 一个都不关、目录不收；写得进去以后巡检接着关", async () => {
    const { scene, tree } = await openPair();
    scene.repos.onFirstGit = () => { scene.rosterWritesFail = true; };

    await scene.finishTicket();

    expect({ live: await scene.live(), closed: scene.closed(), tree: tree.exists }, "记不下来就不许关").toEqual({ live: ["t1", "t11", "t12"], closed: [], tree: true });
    scene.rosterWritesFail = false;
    await scene.patrol();
    expect({ live: await scene.live(), closed: [...scene.closed()].sort(), tree: tree.exists }).toEqual({ live: ["t1"], closed: ["t11", "t12"], tree: false });
  });
});

describe("标准：关了谁、收了什么，收件箱写一句，不叫醒负责人", () => {
  it("一句话点到两个人和收掉的目录，来源 orca:reap，类别不是 done；负责人没被叫醒", async () => {
    const { scene, tree } = await openPair();

    await scene.finishTicket();
    await scene.patrol();

    const told = scene.entries().filter((entry) => entry.from === "orca:reap");
    expect(told, "只写一句").toHaveLength(1);
    expect({ worker: scene.notices("m1:t11").length, verifier: scene.notices("m1:t12").length }, "点名关了谁").toEqual({ worker: 1, verifier: 1 });
    expect(told[0]?.summary, "写明收了什么").toMatch(new RegExp(`${tree.path}|${tree.branch}`, "u"));
    expect(told[0]?.kind, "看板拿 done 判做没做完").not.toBe("done");
    expect([...scene.wakes("m1:t11"), ...scene.wakes("m1:t12"), ...scene.wakes(tree.path)], "关成了不用叫醒").toEqual([]);
  });
});
