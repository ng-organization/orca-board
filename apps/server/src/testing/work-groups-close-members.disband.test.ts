// 验收测试：整组解散时，这个组建的本地分支一起收；内容没合入、没推的不删，返回值里写明是哪几条，带 force 也不删。
// 纯内存，夹具见 work-groups-close-members-test-fixture.ts；真 git 仓库和 orca-base 底座在 work-groups-close-members.disband.integration.test.ts。
import { afterEach, describe, expect, it } from "vitest";
import { CloseScene, LEAD } from "./work-groups-close-members-test-fixture.ts";

const scenes: CloseScene[] = [];
afterEach(async () => {
  for (const scene of scenes.splice(0)) await scene.close();
});

describe("标准：解散时收本地分支，没合入、没推的不删，写明是哪几条", () => {
  it.each([
    { how: "不带 force", force: false },
    { how: "带 force", force: true },
  ])("$how：没合入的、没推的两条分支还在，返回值写明是这两条；已合入的那条删掉", async ({ force }) => {
    const scene = new CloseScene();
    scenes.push(scene);
    const merged = scene.tree("101-landed");
    const open = scene.tree("101-open", { merged: false });
    const unpushed = scene.tree("101-unpushed", { unpushed: true });
    await scene.open();

    const answer = await scene.disband(force);

    expect({ open: open.branchExists, unpushed: unpushed.branchExists }, "没合入、没推的分支不许删").toEqual({ open: true, unpushed: true });
    expect(merged.branchExists, "内容已合入的该删").toBe(false);
    expect(answer, "写明没合入的是哪条").toContain(open.branch);
    expect(answer, "写明没推的是哪条").toContain(unpushed.branch);
    expect(await scene.live(), "开组时给的负责人终端不是这个组建的，不关").toEqual(["t1"]);
  });

  it("负责人的终端由别人起、只是借来当负责人：解散不关他；组里的工人关掉", async () => {
    const scene = new CloseScene();
    scenes.push(scene);
    const tree = scene.tree("101-borrowed-lead");
    await scene.member("m1:t11", { labelTicket: 101, cwd: tree.path });
    await scene.open();

    await scene.disband();

    expect(scene.closed(), `${LEAD} 不是这个组建的`).toEqual(["t11"]);
    expect({ tree: tree.exists, branch: tree.branchExists }).toEqual({ tree: false, branch: false });
  });
});
