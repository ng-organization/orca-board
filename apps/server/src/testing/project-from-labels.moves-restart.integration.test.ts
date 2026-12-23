import { expect, it } from "vitest";
import { readAgents, withOtherGroupEnv } from "./project-other-group-test-fixture.ts";
import { NAME_A, addAndSettle, crewLabels, placesOf, trailOf, waitShown, withStream } from "./project-from-labels-test-fixture.ts";
import { SETTLE, makeFolders, readPlaces, terminal, type Folders } from "./project-work-group-test-fixture.ts";

// 验收第 7 条（靠组员挪过去那一半）和第 8 条（后台重启）。
// 仓库 A（alpha-repo）、C（gamma-repo）是临时建的真 git 仓库（远端是造的）；负责人在仓库外。

// 负责人没写项目标签，只有 group 和 where「alpha-repo / lead 1」。前缀只在跟所在项目同名时才去掉，
// 所以每挪一次名字都要跟着变：在「其他」时带前缀，到 A 时去掉，工人换到 C、整组跟过去时又带上。
it("验收 7 名字：没写项目标签的负责人跟着组员挪项目，挪的那一次推送里名字已经按新项目算好", async () => {
  let folders: Folders | null = null;
  await withOtherGroupEnv({
    layout: (root) => {
      folders = makeFolders(root);
      return [terminal("t1", "claude", folders.loose("lead"), null, { group: "g1", where: `${NAME_A} / lead 1` })];
    },
  }, async ({ boot, core }) => {
    if (folders === null) throw new Error("folders were not made");
    const f: Folders = folders;
    const server = await boot();
    await expect.poll(() => readPlaces(server, ["m1:t1"]), { ...SETTLE, message: "组里没人在仓库里，负责人在「其他」" }).toEqual({ "m1:t1": "other" });

    await withStream(server, null, async (stream) => {
      await waitShown(stream, "m1:t1");
      const markerCwd = f.loose("marker");
      await addAndSettle({ core, stream, specs: [terminal("t2", "claude", f.A, "t1", { group: "g1" })], marker: "t90", markerCwd });
      const inOther = { place: "other", name: `${NAME_A} / lead 1` };
      const inA = { place: "A", name: "lead 1" };
      await expect.poll(() => trailOf(stream, "m1:t1"), { ...SETTLE, message: "工人在 A 起来以后" }).toEqual([inOther, inA]);

      core.moveTo("t2", f.C);
      await addAndSettle({ core, stream, specs: [], marker: "t91", markerCwd });
      await expect.poll(() => trailOf(stream, "m1:t1"), { ...SETTLE, message: "工人换到 C 以后" }).toEqual([inOther, inA, { place: "C", name: `${NAME_A} / lead 1` }]);
    });
  });
});

// 第一次开后台时 g1 有工人 t3 在仓库 A 里，负责人 t2 归在 A，看板库里留下记录。后台停着的时候工人关掉了，
// 再开时没有任何终端开在 A 里：看板只能从库里的旧记录认得 A。推送从停之前的序号接着读，重启后的每一步都看得到。
it("验收 8 后台重启：手下没有工人在跑、也没有别的终端开在 A 里，负责人重启后仍只在 A，没在「其他」出现过", async () => {
  await withOtherGroupEnv({
    layout: (root) => {
      const f = makeFolders(root);
      return [
        terminal("t1", "claude", f.loose("base"), null),
        terminal("t2", "claude", f.loose("lead"), "t1", crewLabels("g1", NAME_A, "lead 1")),
        terminal("t3", "claude", f.A, "t2", crewLabels("g1", NAME_A, "worker 1")),
        terminal("t4", "shell", f.loose("marker"), null),
      ];
    },
  }, async ({ boot, core, stop }) => {
    const first = await boot();
    await expect.poll(() => readPlaces(first, ["m1:t2", "m1:t3"]), { ...SETTLE, message: "重启前负责人和工人都在 A" })
      .toEqual({ "m1:t2": "A", "m1:t3": "A" });
    const { latestSeq } = await readAgents(first);
    await stop(first);
    core.remove("t3");

    const second = await boot();
    await withStream(second, latestSeq, async (stream) => {
      await expect.poll(() => readPlaces(second, ["m1:t2", "m1:t3", "m1:t4"]), { ...SETTLE, message: "重启后负责人和 t4 都已列出，工人不在了" })
        .toEqual({ "m1:t2": "A", "m1:t3": "absent", "m1:t4": "other" });
      expect(placesOf(stream, "m1:t2").filter((place) => place !== "A"), "重启后推送里负责人待过的别的地方").toEqual([]);
    });
  });
});
