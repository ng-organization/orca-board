import { expect, it } from "vitest";
import type { CoreTerminalSpec } from "./project-other-group-core-test-fixture.ts";
import { withOtherGroupEnv, type EnvOptions } from "./project-other-group-test-fixture.ts";
import {
  NAME_A, NAME_C, addAndSettle, crewLabels, placesOf, trailOf, waitShown, withStream, type Stop,
} from "./project-from-labels-test-fixture.ts";
import { PROJECT_IDS, SETTLE, makeFolders, readPlaces, terminal, type Folders } from "./project-work-group-test-fixture.ts";

// 验收第 1、2、3、7 条（名字前缀那一半）：标签写明项目的负责人，第一次出现就在那个项目下面。
// 仓库 A（alpha-repo）、C（gamma-repo）、D 是临时建的真 git 仓库（远端是造的）；X 类文件夹不在任何仓库里。
// 开场时 t1 开在仓库 A 里，所以看板已经认得 A。然后看板连上推送，才起上级终端和负责人：
// 推送里负责人每换一次地方或名字都记一笔，只比最后结果会漏掉「先在其他、几分钟后挪走」。

interface Scene {
  readonly machines?: EnvOptions["machines"];
  /** 开场就在的终端（除 t1 以外）。 */
  readonly before?: (f: Folders) => readonly CoreTerminalSpec[];
  /** 看板连上以后才起的终端。 */
  readonly added: (f: Folders) => readonly CoreTerminalSpec[];
  readonly lead: string;
}

interface Watched {
  /** 负责人在推送里的每一步。 */
  readonly trail: readonly Stop[];
  readonly places: readonly string[];
  /** 最后 `/api/agents` 里的位置。 */
  readonly listed: string | undefined;
}

/** 起后台、连上推送、起 `added` 里的终端，返回看到的负责人。 */
async function watchLead(scene: Scene): Promise<Watched> {
  let folders: Folders | null = null;
  const watched: Watched[] = [];
  await withOtherGroupEnv({
    ...(scene.machines !== undefined ? { machines: scene.machines } : {}),
    layout: (root) => {
      folders = makeFolders(root);
      return [terminal("t1", "claude", folders.A, null), ...(scene.before?.(folders) ?? [])];
    },
  }, async ({ boot, core }) => {
    if (folders === null) throw new Error("folders were not made");
    const f: Folders = folders;
    const server = await boot();
    await expect.poll(() => readPlaces(server, ["m1:t1"]), { ...SETTLE, message: "看板已经认得仓库 A" }).toEqual({ "m1:t1": "A" });
    await withStream(server, null, async (stream) => {
      for (const spec of scene.before?.(f) ?? []) await waitShown(stream, `m1:${spec.address}`);
      await addAndSettle({ core, stream, specs: scene.added(f), marker: "t90", markerCwd: f.loose("marker") });
      await waitShown(stream, scene.lead);
      const listed = (await readPlaces(server, [scene.lead]))[scene.lead];
      watched.push({ trail: trailOf(stream, scene.lead), places: placesOf(stream, scene.lead), listed });
    });
  });
  const [seen] = watched;
  if (seen === undefined) throw new Error("the lead was not watched");
  return seen;
}

it("验收 1 远端：负责人和上级终端都在仓库外、标签带 project / group / where、组里没有别人 → 推送里从头到尾只在 A，没在「其他」出现过", async () => {
  const seen = await watchLead({
    machines: { box2: "connected" },
    added: (f) => [
      terminal("box2/t1", "claude", f.loose("remote-base"), null),
      terminal("box2/t2", "claude", f.loose("remote-lead"), "box2/t1", crewLabels("g1", NAME_A, "lead 1")),
    ],
    lead: "m2:t2",
  });
  expect(seen.places).toEqual(["A"]);
  expect(seen.listed).toBe("A");
});

it("验收 2 本机：负责人和上级终端都在仓库外、标签带 project / group / where、组里没有别人 → 推送里从头到尾只在 A，没在「其他」出现过", async () => {
  const seen = await watchLead({
    added: (f) => [
      terminal("t2", "claude", f.loose("base"), null),
      terminal("t3", "claude", f.loose("lead"), "t2", crewLabels("g1", NAME_A, "lead 1")),
    ],
    lead: "m1:t3",
  });
  expect(seen.places).toEqual(["A"]);
  expect(seen.listed).toBe("A");
});

it("验收 2 本机（标签写的是项目号）：orca.project 写 A 的项目号、project 写另一个认得的项目名 gamma-repo → 以项目号为准，只在 A", async () => {
  const seen = await watchLead({
    before: (f) => [terminal("t2", "claude", f.C, null)],
    added: (f) => [
      terminal("t3", "claude", f.loose("base"), null),
      terminal("t4", "claude", f.loose("lead"), "t3", { ...crewLabels("g1", NAME_C, "lead 1"), "orca.project": PROJECT_IDS.A }),
    ],
    lead: "m1:t4",
  });
  expect(seen.places).toEqual(["A"]);
  expect(seen.listed).toBe("A");
});

it("验收 3 上级终端在别的项目 D 的仓库里：负责人直接按标签在 A，没先归到上级的 D", async () => {
  const seen = await watchLead({
    before: (f) => [terminal("t2", "claude", f.D, null)],
    added: (f) => [terminal("t3", "claude", f.loose("lead"), "t2", crewLabels("g1", NAME_A, "lead 1"))],
    lead: "m1:t3",
  });
  expect(seen.places).toEqual(["A"]);
  expect(seen.listed).toBe("A");
});

it("验收 7 名字：按标签归到 A 的负责人，第一次推送出来的名字就是「lead 1」，没有「alpha-repo / 」前缀", async () => {
  const seen = await watchLead({
    added: (f) => [
      terminal("t2", "claude", f.loose("base"), null),
      terminal("t3", "claude", f.loose("lead"), "t2", crewLabels("g1", NAME_A, "lead 1")),
    ],
    lead: "m1:t3",
  });
  expect(seen.trail).toEqual([{ place: "A", name: "lead 1" }]);
});
