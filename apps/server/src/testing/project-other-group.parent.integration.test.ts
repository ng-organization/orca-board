import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  OTHER_KIND, describeGroups, groupOf, groupsHolding, makeFolder, makeRepo, readAgents, withOtherGroupEnv,
  type SeenAgents,
} from "./project-other-group-test-fixture.ts";

// #434 验收第 1–3 条：后台用假的 herdr-core 摆出终端，看 `/api/agents` 返回的分组。
// 「同一组」按返回里哪些终端在同一个 project 里判，不看组号怎么算；「其他」组按 `kind: "other"` 认。
// 仓库是测试里临时建的真 git 仓库（远端地址是造的），仓库外的文件夹都在临时目录里（临时目录本身不在仓库里）。
// 终端编号：本机 m1 上的 `tN` 在接口里是 `m1:tN`；后台给第一台远端电脑编号 m2（`box2/tN` 是 `m2:tN`）。

const ALPHA_ORIGIN = "https://example.com/example-org/alpha-repo.git";
const SETTLE = { timeout: 3_000, interval: 25 } as const;

/** 等后台把 herdr-core 里的终端都摆出来（`ids` 全部出现在返回里）、没有还在「正在识别」的以后，返回那一刻的分组。 */
async function agentsShowing(read: () => Promise<SeenAgents>, ids: readonly string[]): Promise<SeenAgents> {
  return vi.waitFor(async () => {
    const seen = await read();
    expect(ids.filter((id) => groupsHolding(seen, id).length === 0), describeGroups(seen).join(" ")).toEqual([]);
    expect(seen.groups.map((g) => g.kind), describeGroups(seen).join(" ")).not.toContain("resolving");
    return seen;
  }, SETTLE);
}

/** 断言 `ids` 都跟 `anchor` 在同一组、各只出现一次，且那一组不是「其他」。 */
function expectSameProjectAs(seen: SeenAgents, anchor: string, ids: readonly string[]): void {
  const where = describeGroups(seen).join(" ");
  const anchorGroup = groupOf(seen, anchor);
  if (typeof anchorGroup === "string") throw new Error(`${anchorGroup}: ${where}`);
  expect(anchorGroup.kind, where).not.toBe(OTHER_KIND);
  expect(Object.fromEntries(ids.map((id) => {
    const g = groupOf(seen, id);
    return [id, typeof g === "string" ? g : g.id === anchorGroup.id ? "same group as anchor" : `in ${g.kind}:${g.name ?? g.id}`];
  })), where).toEqual(Object.fromEntries(ids.map((id) => [id, "same group as anchor"])));
}

it("#434 验收 1 跟着 parent（AI）：仓库 A 里的 AI P 开了仓库外 X 里的 AI C，C 又开了仓库外 Z 里的 AI D → C、D 都在 A 那组", async () => {
  await withOtherGroupEnv({
    layout: (root) => {
      const alpha = makeRepo(join(root, "work", "alpha-repo"), ALPHA_ORIGIN);
      const x = makeFolder(join(root, "loose", "scratch-x"));
      const z = makeFolder(join(root, "loose", "deeper", "scratch-z"));
      return [
        { address: "t1", name: "p-claude", kind: "claude", cwd: alpha, parent: null },
        { address: "t2", name: "c-claude", kind: "claude", cwd: x, parent: "t1" },
        { address: "t3", name: "d-claude", kind: "claude", cwd: z, parent: "t2" },
      ];
    },
  }, async ({ boot }) => {
    const server = await boot();
    const seen = await agentsShowing(() => readAgents(server), ["m1:t1", "m1:t2", "m1:t3"]);
    expectSameProjectAs(seen, "m1:t1", ["m1:t2", "m1:t3"]);
    expect(seen.groups.filter((g) => g.members.length > 0), describeGroups(seen).join(" ")).toHaveLength(1);
  });
});

it("#434 验收 1 跟着 parent（普通终端）：仓库 A 里的普通终端 P 开了仓库外 X 里的普通终端 C，C 又开了仓库外 Z 里的普通终端 D → C、D 都在 A 那组", async () => {
  await withOtherGroupEnv({
    layout: (root) => {
      const alpha = makeRepo(join(root, "work", "alpha-repo"), ALPHA_ORIGIN);
      const x = makeFolder(join(root, "loose", "scratch-x"));
      const z = makeFolder(join(root, "loose", "deeper", "scratch-z"));
      return [
        { address: "t1", name: "p-shell", kind: "shell", cwd: alpha, parent: null },
        { address: "t2", name: "c-shell", kind: "shell", cwd: x, parent: "t1" },
        { address: "t3", name: "d-shell", kind: "shell", cwd: z, parent: "t2" },
      ];
    },
  }, async ({ boot }) => {
    const server = await boot();
    const seen = await agentsShowing(() => readAgents(server), ["m1:t1", "m1:t2", "m1:t3"]);
    expectSameProjectAs(seen, "m1:t1", ["m1:t2", "m1:t3"]);
    expect(seen.groups.filter((g) => g.members.length > 0), describeGroups(seen).join(" ")).toHaveLength(1);
  });
});

// 本机：t1 仓库外没 parent；t2 的 parent t99 不在看板上；t3 ⇄ t4 的 parent 成环（都在仓库外）；
// t5 的 parent t6 也在仓库外、t6 没 parent（往上找到头也找不到）；t7 在仓库 A 里，作对照。
// 远端电脑 box2（连着）：box2/t1 在那台电脑的仓库外文件夹里，没 parent。
it("#434 验收 2 找不到归其他：没 parent、parent 不在看板上、parent 成环、往上找到头都在仓库外 → 都在同一个「其他」组；整个返回只有一个 kind other 的组，两台电脑的这类终端在同一组", async () => {
  await withOtherGroupEnv({
    machines: { box2: "connected" },
    layout: (root) => {
      const alpha = makeRepo(join(root, "work", "alpha-repo"), ALPHA_ORIGIN);
      const loose = (name: string): string => makeFolder(join(root, "loose", name));
      const remoteLoose = makeFolder(join(root, "box2-disk", "notes"));
      return [
        { address: "t1", name: "lonely-claude", kind: "claude", cwd: loose("solo"), parent: null },
        { address: "t2", name: "orphan-shell", kind: "shell", cwd: loose("orphan"), parent: "t99" },
        { address: "t3", name: "ring-claude", kind: "claude", cwd: loose("ring-a"), parent: "t4" },
        { address: "t4", name: "ring-shell", kind: "shell", cwd: loose("ring-b"), parent: "t3" },
        { address: "t5", name: "chain-claude", kind: "claude", cwd: loose("chain-child"), parent: "t6" },
        { address: "t6", name: "chain-shell", kind: "shell", cwd: loose("chain-root"), parent: null },
        { address: "t7", name: "repo-claude", kind: "claude", cwd: alpha, parent: null },
        { address: "box2/t1", name: "remote-loose-claude", kind: "claude", cwd: remoteLoose, parent: null },
      ];
    },
  }, async ({ boot }) => {
    const server = await boot();
    const expectedOther = ["m1:t1", "m1:t2", "m1:t3", "m1:t4", "m1:t5", "m1:t6", "m2:t1"];
    const seen = await agentsShowing(() => readAgents(server), [...expectedOther, "m1:t7"]);
    const where = describeGroups(seen).join(" ");
    const others = seen.groups.filter((g) => g.kind === OTHER_KIND);
    expect(others.length, `kind other 的组数：${where}`).toBe(1);
    expect(others[0]?.members, where).toEqual(expectedOther);
    expectSameProjectAs(seen, "m1:t7", []);
    expect(groupOf(seen, "m1:t7"), where).toMatchObject({ members: ["m1:t7"] });
  });
});

// 本机：t1 在有远端的仓库 alpha-repo；t2 在没远端的仓库 local-repo；
// t3 在仓库外的文件夹 scratch-x；t4 在仓库外一个跟真仓库同名的文件夹 elsewhere/alpha-repo；
// t5（AI）、t6（普通终端）都开在后台的家目录里、没 parent。
it("#434 验收 3 不再按路径成组：仓库外的文件夹、家目录都不单独成组（kind local 的组只对应没远端的仓库）；家目录里没 parent 的终端在「其他」", async () => {
  await withOtherGroupEnv({
    layout: (root) => {
      const alpha = makeRepo(join(root, "work", "alpha-repo"), ALPHA_ORIGIN);
      const localRepo = makeRepo(join(root, "work", "local-repo"), null);
      const home = join(root, "home");
      return [
        { address: "t1", name: "alpha-claude", kind: "claude", cwd: alpha, parent: null },
        { address: "t2", name: "local-claude", kind: "claude", cwd: localRepo, parent: null },
        { address: "t3", name: "scratch-claude", kind: "claude", cwd: makeFolder(join(root, "loose", "scratch-x")), parent: null },
        { address: "t4", name: "lookalike-shell", kind: "shell", cwd: makeFolder(join(root, "elsewhere", "alpha-repo")), parent: null },
        { address: "t5", name: "home-claude", kind: "claude", cwd: home, parent: null },
        { address: "t6", name: "home-shell", kind: "shell", cwd: home, parent: null },
      ];
    },
  }, async ({ boot }) => {
    const server = await boot();
    const seen = await agentsShowing(() => readAgents(server), ["m1:t1", "m1:t2", "m1:t3", "m1:t4", "m1:t5", "m1:t6"]);
    const where = describeGroups(seen).join(" ");
    const projects = seen.groups.filter((g) => g.kind !== OTHER_KIND && g.members.length > 0);
    expect(projects.map((g) => g.members.join(",")).sort(), `仓库外不该有组：${where}`).toEqual(["m1:t1", "m1:t2"]);
    const localGroups = seen.groups.filter((g) => g.kind === "local");
    expect(localGroups.filter((g) => g.members.some((id) => id !== "m1:t2")).map((g) => g.name), `kind local 的组只能是没远端的仓库 local-repo：${where}`).toEqual([]);
    const others = seen.groups.filter((g) => g.kind === OTHER_KIND);
    expect(others.map((g) => g.members.join(",")), where).toEqual(["m1:t3,m1:t4,m1:t5,m1:t6"]);
  });
});
