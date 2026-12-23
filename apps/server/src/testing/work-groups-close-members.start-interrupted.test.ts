// 验收测试：开组写到一半断掉，索引和组文档只写成一份；以后列组、收目录时认得出它，不把它的目录当成没主的收掉。
// 不管先写哪一份：只要组文档写成了，这个组就能用，就要列得出来。夹具见 work-groups-close-members-test-fixture.ts。
import { afterEach, describe, expect, it } from "vitest";
import { CloseScene, GROUP_ID } from "./work-groups-close-members-test-fixture.ts";

const scenes: CloseScene[] = [];
afterEach(async () => {
  for (const scene of scenes.splice(0)) await scene.close();
});

const GAP_SECONDS = 300;
const HALF_TICKET = 103;

describe("标准：开组写到一半断掉，以后认得出这个组", () => {
  it.each([1, 2])("写成 %i 份文档后断线 → 重启后列组不漏它，巡检不收它登记的目录；真没主的目录照收", async (writes) => {
    const scene = new CloseScene();
    scenes.push(scene);
    scene.sweepGapSeconds = GAP_SECONDS;
    scene.tree("101-healthy", { merged: false });
    // 都是没干过活的空分支：没主的巡检会收，登记着的不收，收没收只看认不认得出这个组。
    const half = scene.repos.add("103-half", HALF_TICKET, { untouched: true });
    const orphan = scene.repos.add("999-orphan", 999, { untouched: true });
    await scene.core.addTerminal("m1:t2");
    await scene.open();
    scene.docWritesLeft = writes;
    expect(await scene.startGroup(HALF_TICKET, "m1:t2"), "前提：开到一半断了").toBe(false);
    await scene.restart();

    const started = scene.registerInStarted(HALF_TICKET, half);
    expect([...(await scene.listedGroups())].sort(), "写成了组文档的组都要列得出来").toEqual([GROUP_ID, ...started].sort());
    await scene.patrol();
    scene.clockAheadMs = (GAP_SECONDS + 1) * 1_000;
    await scene.patrol();

    expect(started.map(() => half.exists), "登记在组文档里的目录不是没主的").toEqual(started.map(() => true));
    expect(orphan.exists, "对照：真没主的目录收掉了，说明巡检真的跑过").toBe(false);
  });
});
