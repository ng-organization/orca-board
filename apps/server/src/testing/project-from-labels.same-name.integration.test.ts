import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { API_PREFIX, type RunningServer } from "../index.ts";
import { NAME_A, NAME_C, addAndSettle, crewLabels, placesOf, trailOf, withStream } from "./project-from-labels-test-fixture.ts";
import type { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";
import { makeRepo, ownerHeaders, withOtherGroupEnv, type EnvOptions, type OtherGroupEnv } from "./project-other-group-test-fixture.ts";
import { PROJECT_IDS, SETTLE, makeFolders, readPlaces, terminal, type Folders } from "./project-work-group-test-fixture.ts";

// 归好以后别的终端再有动静：同一项目名字大小写不同、出现又消失的同名项目、标签中途改掉或去掉。
// 都看推送里的每一步，只比最后结果会漏掉来回跳。

interface Scene extends OtherGroupEnv {
  readonly f: Folders;
  readonly server: RunningServer;
  readonly stream: BoardStream;
}

/** 开场只有 t1 开在仓库 A 里；看板认得 A 并连上推送以后跑 `body`。 */
async function withRepoA(options: Pick<EnvOptions, "machines">, body: (scene: Scene) => Promise<void>): Promise<void> {
  let folders: Folders | null = null;
  await withOtherGroupEnv({
    ...options,
    layout: (root) => {
      folders = makeFolders(root);
      return [terminal("t1", "claude", folders.A, null)];
    },
  }, async (env) => {
    if (folders === null) throw new Error("folders were not made");
    const f: Folders = folders;
    const server = await env.boot();
    await expect.poll(() => readPlaces(server, ["m1:t1"]), { ...SETTLE, message: "看板已经认得仓库 A" }).toEqual({ "m1:t1": "A" });
    await withStream(server, null, (stream) => body({ ...env, f, server, stream }));
  });
}

const NamedProjectsSchema = z.object({ projects: z.array(z.object({ id: z.string(), name: z.string() })) });

async function nameOfA(server: RunningServer): Promise<string | undefined> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, { headers: ownerHeaders(server) });
  return parseJson(await res.text(), NamedProjectsSchema).projects.find((project) => project.id === PROJECT_IDS.A)?.name;
}

it("同一个仓库的两份克隆名字大小写不同，两边轮流有动静 → 按名字归的负责人只在 A，项目名不变，也不多推送", async () => {
  await withRepoA({}, async ({ root, core, f, server, stream }) => {
    const markerCwd = f.loose("marker");
    const upper = makeRepo(join(root, "elsewhere", "upper"), "https://example.com/example-org/Alpha-Repo.git");
    const lead = terminal("t3", "claude", f.loose("lead"), null, crewLabels("g1", NAME_A, "lead 1"));
    await addAndSettle({ core, stream, specs: [lead, terminal("t2", "claude", upper, null)], marker: "t90", markerCwd });
    const upserts = (): number => stream.frames.filter((frame) => JSON.stringify(frame.data).includes('"id":"m1:t3"')).length;
    const before = upserts();
    for (const [index, [address, cwd]] of ([["t1", f.A], ["t2", upper], ["t1", f.A], ["t2", upper]] as const).entries()) {
      core.moveTo(address, cwd);
      await addAndSettle({ core, stream, specs: [], marker: `t${String(91 + index)}`, markerCwd });
      expect(await nameOfA(server)).toBe(NAME_A);
    }
    expect(trailOf(stream, "m1:t3")).toEqual([{ place: "A", name: "lead 1" }]);
    expect(upserts(), "两边轮流有动静时，负责人没有新推送").toBe(before);
  });
});

it("出现同名的本地仓库 → 负责人写「正在识别项目…」；那边的终端关掉 → 不用重启就回到 A", async () => {
  await withRepoA({}, async ({ root, core, f, stream }) => {
    const markerCwd = f.loose("marker");
    const twin = makeRepo(join(root, "elsewhere", NAME_A), null);
    const lead = terminal("t3", "claude", f.loose("lead"), null, crewLabels("g1", NAME_A, "lead 1"));
    await addAndSettle({ core, stream, specs: [lead], marker: "t90", markerCwd });
    await addAndSettle({ core, stream, specs: [terminal("t2", "claude", twin, null)], marker: "t91", markerCwd });
    await expect.poll(() => placesOf(stream, "m1:t3"), SETTLE).toEqual(["A", "resolving"]);
    core.remove("t2");
    await addAndSettle({ core, stream, specs: [], marker: "t92", markerCwd });
    expect(placesOf(stream, "m1:t3")).toEqual(["A", "resolving", "A"]);
  });
});

it("标签中途改成另一个项目、再去掉 → 归属跟着变，去掉以后按没写标签的规则在「其他」", async () => {
  await withRepoA({}, async ({ core, f, stream }) => {
    const markerCwd = f.loose("marker");
    const leadWith = (labels: Record<string, string>) => terminal("t3", "claude", f.loose("lead"), null, labels);
    const inC = terminal("t2", "claude", f.C, null);
    await addAndSettle({ core, stream, specs: [inC, leadWith(crewLabels("g1", NAME_A, "lead 1"))], marker: "t90", markerCwd });
    await expect.poll(() => placesOf(stream, "m1:t2").at(-1), { ...SETTLE, message: "看板已经认得仓库 C" }).toBe("C");
    await addAndSettle({ core, stream, specs: [leadWith(crewLabels("g1", NAME_C, "lead 1"))], marker: "t91", markerCwd });
    await addAndSettle({ core, stream, specs: [leadWith({ group: "g1" })], marker: "t92", markerCwd });
    await expect.poll(() => placesOf(stream, "m1:t3"), SETTLE).toEqual(["A", "C", "other"]);
  });
});

it("标签指到别的电脑的本地项目 → 当作没写标签，最后在「其他」", async () => {
  await withRepoA({ machines: { box2: "connected" } }, async ({ root, core, f, server, stream }) => {
    const markerCwd = f.loose("marker");
    const solo = makeRepo(join(root, "work", "solo"), null);
    await addAndSettle({ core, stream, specs: [terminal("t2", "claude", solo, null)], marker: "t90", markerCwd });
    const readSoloId = async (): Promise<string | undefined> => {
      const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, { headers: ownerHeaders(server) });
      return parseJson(await res.text(), NamedProjectsSchema).projects.find((project) => project.name === "solo")?.id;
    };
    await expect.poll(readSoloId, { ...SETTLE, message: "看板已经认得 solo" }).toBeDefined();
    const soloId = await readSoloId();
    if (soloId === undefined) throw new Error("the board does not list solo");
    const byName = terminal("box2/t1", "claude", f.loose("by-name"), null, crewLabels("g1", "solo", "lead 1"));
    const byId = terminal("box2/t2", "claude", f.loose("by-id"), null, { group: "g2", "orca.project": soloId });
    await addAndSettle({ core, stream, specs: [byName, byId], marker: "t91", markerCwd });
    // 没认过的目录里新开的终端先放「正在识别项目…」，认出来挪一次（#1388）。
    await expect.poll(() => placesOf(stream, "m2:t1"), SETTLE).toEqual(["resolving", "other"]);
    await expect.poll(() => placesOf(stream, "m2:t2"), SETTLE).toEqual(["resolving", "other"]);
  });
});

it("看板显示名是 alpha-repo，where 的前缀按另一份克隆写成 Alpha-Repo → 写没写项目标签都去掉前缀；挪项目时也一样", async () => {
  await withRepoA({}, async ({ root, core, f, stream }) => {
    const markerCwd = f.loose("marker");
    const upper = makeRepo(join(root, "elsewhere", "upper"), "https://example.com/example-org/Alpha-Repo.git");
    const where = (title: string) => ({ where: `Alpha-Repo / ${title}` });
    const specs = [
      terminal("t2", "claude", upper, null, where("worker")),
      terminal("t3", "claude", f.loose("lead"), null, { ...where("lead 1"), project: "Alpha-Repo" }),
      terminal("t4", "claude", f.loose("mover"), null, { ...where("mover"), group: "g1" }),
    ];
    await addAndSettle({ core, stream, specs, marker: "t90", markerCwd });
    await expect.poll(() => trailOf(stream, "m1:t2"), SETTLE)
      .toEqual([{ place: "resolving", name: "Alpha-Repo / worker" }, { place: "A", name: "worker" }]);
    expect(trailOf(stream, "m1:t3")).toEqual([{ place: "A", name: "lead 1" }]);
    await expect.poll(() => placesOf(stream, "m1:t4").at(-1), SETTLE).toBe("other");
    await addAndSettle({ core, stream, specs: [terminal("t5", "claude", upper, null, { group: "g1" })], marker: "t91", markerCwd });
    await expect.poll(() => trailOf(stream, "m1:t4"), SETTLE).toEqual([
      { place: "resolving", name: "Alpha-Repo / mover" }, { place: "other", name: "Alpha-Repo / mover" }, { place: "A", name: "mover" },
    ]);
  });
});
