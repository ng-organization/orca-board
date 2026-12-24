import { join } from "node:path";
import { ListAgentsOutputSchema, parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { API_PREFIX } from "../index.ts";
import { groupOf, makeRepo, ownerHeaders, readAgents, withOtherGroupEnv } from "./project-other-group-test-fixture.ts";
import { NAME_A, NAME_C, addAndSettle, crewLabels, placesOf, withStream } from "./project-from-labels-test-fixture.ts";
import { PROJECT_IDS, SETTLE, makeFolders, readPlaces, terminal, type Folders, type RepoKey } from "./project-work-group-test-fixture.ts";

// 验收第 4、5 条：标签写了项目，但看板对不上是哪个，或者那个项目不能安到这台电脑上。
// 仓库 A（alpha-repo）、C（gamma-repo）是临时建的真 git 仓库（远端是造的）；负责人和它的上级终端都在仓库外。
// 「正在识别项目…」在接口里是 kind 为 resolving 的那一组。

interface UnresolvedCase {
  readonly title: string;
  /** 写在负责人和工人标签上的项目。 */
  readonly labels: Readonly<Record<string, string>>;
  /** 开场时看板上另有一个也叫 alpha-repo、远端不同的仓库。 */
  readonly namesake: boolean;
  /** 第一个工人在哪个仓库里起来。 */
  readonly worker: RepoKey;
}

const CASES: readonly UnresolvedCase[] = [
  { title: "project 写的项目名看板还不认得", labels: crewLabels("g1", NAME_C, "lead 1"), namesake: false, worker: "C" },
  { title: "orca.project 写的项目号看板还不认得", labels: { group: "g1", "orca.project": PROJECT_IDS.C }, namesake: false, worker: "C" },
  { title: "project 写的项目名有两个同名的", labels: crewLabels("g1", NAME_A, "lead 1"), namesake: true, worker: "A" },
];

it.each(CASES)("验收 4 $title → 负责人先写「正在识别项目…」、不在「其他」；第一个工人在仓库 $worker 里起来以后两个都归对", async ({ labels, namesake, worker }) => {
  let folders: Folders | null = null;
  await withOtherGroupEnv({
    layout: (root) => {
      folders = makeFolders(root);
      const twin = join(root, "elsewhere", NAME_A);
      return [
        terminal("t1", "claude", folders.A, null),
        ...(namesake ? [terminal("t2", "claude", makeRepo(twin, "https://example.com/other-org/alpha-repo.git"), null)] : []),
      ];
    },
  }, async ({ boot, core }) => {
    if (folders === null) throw new Error("folders were not made");
    const f: Folders = folders;
    const server = await boot();
    const known = namesake ? { "m1:t1": "A", "m1:t2": `remote_repo:${NAME_A}` } : { "m1:t1": "A" };
    await expect.poll(() => readPlaces(server, Object.keys(known)), { ...SETTLE, message: "开场的项目都认出来了" }).toEqual(known);

    await withStream(server, null, async (stream) => {
      const markerCwd = f.loose("marker");
      const lead = [terminal("t10", "claude", f.loose("base"), null), terminal("t11", "claude", f.loose("lead"), "t10", labels)];
      await addAndSettle({ core, stream, specs: lead, marker: "t90", markerCwd });
      expect(placesOf(stream, "m1:t11"), "组里还没有工人").toEqual(["resolving"]);

      await addAndSettle({ core, stream, specs: [terminal("t12", "claude", f[worker], "t11", labels)], marker: "t91", markerCwd });
      await expect.poll(() => placesOf(stream, "m1:t11"), { ...SETTLE, message: "工人起来以后" }).toEqual(["resolving", worker]);
      expect(await readPlaces(server, ["m1:t11", "m1:t12"])).toEqual({ "m1:t11": worker, "m1:t12": worker });
    });
  });
});

// t1 开在本机一个没有远端地址的仓库 solo 里，所以 solo 是只在本机的项目。标签写着 solo 的终端：
// 本机的照标签归进去（说明标签是读了的），box2 上的两个（一个写项目名，一个写项目号）都不能归进去。
it("验收 5 标签写的是另一台电脑的本地项目：本机终端照标签归进去，box2 的终端不采用，/api/agents 照样过契约校验", async () => {
  let folders: Folders | null = null;
  await withOtherGroupEnv({
    machines: { box2: "connected" },
    layout: (root) => {
      folders = makeFolders(root);
      return [terminal("t1", "claude", makeRepo(join(root, "work", "solo"), null), null)];
    },
  }, async ({ boot, core }) => {
    if (folders === null) throw new Error("folders were not made");
    const f: Folders = folders;
    const server = await boot();
    const soloPlace = "local:solo";
    await expect.poll(() => readPlaces(server, ["m1:t1"]), { ...SETTLE, message: "看板认得本机项目 solo" }).toEqual({ "m1:t1": soloPlace });
    const solo = groupOf(await readAgents(server), "m1:t1");
    if (typeof solo === "string") throw new Error(solo);

    await withStream(server, null, async (stream) => {
      const specs = [
        terminal("box2/t1", "claude", f.loose("remote-by-name"), null, crewLabels("g1", "solo", "lead 1")),
        terminal("box2/t2", "claude", f.loose("remote-by-id"), null, { group: "g2", "orca.project": solo.id }),
        terminal("t2", "claude", f.loose("local-lead"), null, crewLabels("g3", "solo", "lead 3")),
      ];
      await addAndSettle({ core, stream, specs, marker: "t90", markerCwd: f.loose("marker") });

      const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, { headers: ownerHeaders(server) });
      const text = await res.text();
      expect(res.status, text.slice(0, 300)).toBe(200);
      const listed = parseJson(text, ListAgentsOutputSchema);
      expect(listed.projects.find((project) => project.id === solo.id)?.agents.map((agent) => agent.id).sort()).toEqual(["m1:t1", "m1:t2"]);
      await expect.poll(() => placesOf(stream, "m2:t1"), { ...SETTLE, message: "写项目名的远端终端推送过，但没进过 solo" }).toEqual(["resolving", "other"]);
      await expect.poll(() => placesOf(stream, "m2:t2"), { ...SETTLE, message: "写项目号的远端终端推送过，但没进过 solo" }).toEqual(["resolving", "other"]);
    });
  });
});
