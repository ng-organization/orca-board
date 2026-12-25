// 验收测试：目录里还有活终端（但不是这张单要关的人）时，目录有没提交改动或没推提交的原因也要告诉负责人，人和目录都留着。
import { afterEach, describe, expect, it } from "vitest";
import { CloseScene, NEXT_TICKET, TICKET, plainWording, type MemberSpec } from "../testing/work-groups-close-members-test-fixture.ts";

const scenes: CloseScene[] = [];
afterEach(async () => {
  for (const scene of scenes.splice(0)) await scene.close();
});

interface OccupantCase {
  readonly who: string;
  readonly spec: Omit<MemberSpec, "cwd">;
  readonly inSubdir?: boolean;
}

const OCCUPANTS: readonly OccupantCase[] = [
  { who: "同时挂着下一张单的人", spec: { labelTicket: NEXT_TICKET, stagedTicket: TICKET } },
  { who: "只做下一张单的人", spec: { labelTicket: NEXT_TICKET, stagedTicket: NEXT_TICKET } },
  { who: "未登记进花名册的活终端", spec: { unlisted: true }, inSubdir: true },
];

const TREE_PROBLEMS = [
  { what: "没提交", options: { dirty: true } },
  { what: "没推", options: { unpushed: true } },
] as const;

describe("目录里待着的不是要关的人时，也要先把目录没过的原因告诉负责人", () => {
  for (const occupant of OCCUPANTS) {
    it.each(TREE_PROBLEMS)(`${occupant.who}在目录里且目录$what → 人和目录都留着，负责人只收到一条消息与一次叫醒`, async ({ options }) => {
      const scene = new CloseScene();
      scenes.push(scene);
      const tree = scene.tree("101-occupied", options);
      const cwd = occupant.inSubdir === true ? `${tree.path}/packages` : tree.path;
      await scene.member("m1:t11", { ...occupant.spec, cwd });
      await scene.open();

      await scene.finishTicket();
      await scene.patrol();

      expect({ live: await scene.live(), tree: tree.exists, closed: scene.closed() }).toEqual({
        live: ["t1", "t11"],
        tree: true,
        closed: [],
      });
      expect(scene.notices(tree.path), "收件箱应有一条写明该目录保留原因的条目").toHaveLength(1);
      expect(scene.wakes(tree.path), "负责人应被叫醒一次，巡检不重复叫醒").toHaveLength(1);
    });
  }

  it("没提交与没推两种原因的说明措辞有区分", async () => {
    const wordings: string[] = [];
    for (const { options } of TREE_PROBLEMS) {
      const scene = new CloseScene();
      scenes.push(scene);
      const tree = scene.tree("101-wording", options);
      await scene.member("m1:t11", { labelTicket: NEXT_TICKET, stagedTicket: TICKET, cwd: tree.path });
      await scene.open();
      await scene.finishTicket();
      wordings.push(plainWording(scene.notices(tree.path).map((entry) => entry.summary).join(" "), scene));
    }
    expect(wordings).not.toContain("");
    expect(new Set(wordings).size, JSON.stringify(wordings)).toBe(TREE_PROBLEMS.length);
  });
});
