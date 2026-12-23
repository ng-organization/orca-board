import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  OTHER_KIND, describeGroups, groupOf, groupsHolding, makeFolder, makeRepo, readAgents, withOtherGroupEnv,
  type SeenAgents,
} from "./project-other-group-test-fixture.ts";

// #434 验收第 4、5 条：后台用假的 herdr-core 摆出终端，看 `/api/agents` 返回的分组怎么跟着变。
// 「同一组」按返回里哪些终端在同一个 project 里判，不看组号怎么算；「其他」组按 `kind: "other"` 认。
// 第 4 条：P 是普通终端，`cd` 到仓库 B 由 herdr-core 推一条 foreground 事件（cwd 变了）；P 没了由 herdr-core 推 removed 事件。
// 第 5 条：远端电脑 box2 的磁盘用临时目录里的文件夹代替，herdr-core 在它连着时替后台在那里跑 git，断开后拒绝；
// 后台查项目的缓存时间调到最短的 1 秒；断开、等后台查到 box2 连不上后，把进程里的时钟往前拨过缓存时间，
// 再让 herdr-core 断线重连（后台重新订阅、拿到全量终端）。这样「之前认出过的就沿用」不是靠缓存还没过期碰巧对的。

const SETTLE = { timeout: 2_500, interval: 25 } as const;
const ALPHA_ORIGIN = "https://example.com/example-org/alpha-repo.git";
const BETA_ORIGIN = "https://example.com/example-org/beta-repo.git";
const GAMMA_ORIGIN = "https://example.com/example-org/gamma-repo.git";
// 后台查项目的缓存时间设成 1 秒；断开后把进程里的时钟往前拨 5 秒（只拨 Date，计时器照常走），缓存一定已过期。
const CACHE_EXPIRED_MS = 5_000;

/** `id` 所在组的说明：只在一组时是那组的号（「其他」「正在识别」不算项目），否则说明在几组里。 */
function placeOf(seen: SeenAgents, id: string): string {
  const g = groupOf(seen, id);
  return typeof g === "string" ? g : g.kind === OTHER_KIND || g.kind === "resolving" ? g.kind : `project ${g.id}`;
}

/** 一直读 `/api/agents`，直到 `check` 不再抛错；超时就把最后一次的失败和分组一起报出来。 */
async function waitForGroups(read: () => Promise<SeenAgents>, check: (seen: SeenAgents, where: string) => void): Promise<SeenAgents> {
  return vi.waitFor(async () => {
    const seen = await read();
    check(seen, describeGroups(seen).join(" "));
    return seen;
  }, SETTLE);
}

// 本机：t1 普通终端 P 在仓库 A；t2 AI C 在仓库外 X、parent 是 P；t3 AI 在仓库 B，作 B 那组的对照。
it("#434 验收 4 跟着变：P 换到仓库 B（cwd 变了）后 C 跟着到 B 那组；P 从看板上没了后 C 到「其他」；旧组里不留 C", async () => {
  let beta = "";
  await withOtherGroupEnv({
    layout: (root) => {
      const alpha = makeRepo(join(root, "work", "alpha-repo"), ALPHA_ORIGIN);
      beta = makeRepo(join(root, "work", "beta-repo"), BETA_ORIGIN);
      return [
        { address: "t1", name: "p-shell", kind: "shell", cwd: alpha, parent: null },
        { address: "t2", name: "c-claude", kind: "claude", cwd: makeFolder(join(root, "loose", "scratch-x")), parent: "t1" },
        { address: "t3", name: "beta-claude", kind: "claude", cwd: beta, parent: null },
      ];
    },
  }, async ({ boot, core }) => {
    const server = await boot();
    const read = (): Promise<SeenAgents> => readAgents(server);
    await waitForGroups(read, (seen, where) => {
      expect(placeOf(seen, "m1:t1"), where).toMatch(/^project /u);
      expect(placeOf(seen, "m1:t2"), `开始时 C 跟着 P 在 A：${where}`).toBe(placeOf(seen, "m1:t1"));
      expect(placeOf(seen, "m1:t3"), `A、B 是两组：${where}`).not.toBe(placeOf(seen, "m1:t1"));
    });

    core.moveTo("t1", beta);
    await waitForGroups(read, (seen, where) => {
      expect({ p: placeOf(seen, "m1:t1"), c: placeOf(seen, "m1:t2") }, `P 到 B 后 P、C 都在 B 那组（旧组里不留 C）：${where}`)
        .toEqual({ p: placeOf(seen, "m1:t3"), c: placeOf(seen, "m1:t3") });
      expect(placeOf(seen, "m1:t3"), where).toMatch(/^project /u);
    });

    core.remove("t1");
    const after = await waitForGroups(read, (seen, where) => {
      expect(groupsHolding(seen, "m1:t1"), `P 已不在看板上：${where}`).toEqual([]);
      expect(placeOf(seen, "m1:t2"), `P 没了后 C 只在「其他」（旧组里不留 C）：${where}`).toBe("other");
    });
    expect(placeOf(after, "m1:t3"), describeGroups(after).join(" ")).toMatch(/^project /u);
  });
});

// 远端电脑 box2：t1、t2（都是 AI）在 box2 上的仓库 A 里（t2 在它的子文件夹），先在连着时认出；
// 断开后 herdr-core 重连时的全量里多了 t3（AI，在 box2 上的仓库 C 里，后台从没认出过）。
it("#434 验收 5 连不上的机器：远端仓库 A 里的终端先认出在 A 组，机器断开后仍在 A 组；从没认出过的终端在断开时在「其他」", async () => {
  let gammaOnBox2 = "";
  await withOtherGroupEnv({
    machines: { box2: "connected" },
    configToml: "project_cache_ttl_ms = 1000",
    layout: (root) => {
      const alphaOnBox2 = makeRepo(join(root, "box2-disk", "alpha-repo"), ALPHA_ORIGIN);
      gammaOnBox2 = makeRepo(join(root, "box2-disk", "gamma-repo"), GAMMA_ORIGIN);
      return [
        { address: "box2/t1", name: "remote-claude", kind: "claude", cwd: alphaOnBox2, parent: null },
        { address: "box2/t2", name: "remote-sub-claude", kind: "claude", cwd: makeFolder(join(alphaOnBox2, "src")), parent: null },
      ];
    },
  }, async ({ boot, core }) => {
    const server = await boot();
    const read = (): Promise<SeenAgents> => readAgents(server);
    const before = await waitForGroups(read, (seen, where) => {
      expect(placeOf(seen, "m2:t1"), `连着时认出仓库 A：${where}`).toMatch(/^project /u);
      expect(placeOf(seen, "m2:t2"), where).toBe(placeOf(seen, "m2:t1"));
    });
    const alphaPlace = placeOf(before, "m2:t1");

    core.setMachineState("box2", "unreachable");
    const served = core.machineStatesServed;
    await vi.waitFor(() => { expect(core.machineStatesServed, "后台又查过两次机器状态（已知道 box2 断开）").toBeGreaterThan(served + 1); }, SETTLE);
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true, now: Date.now() + CACHE_EXPIRED_MS });
    try {
      core.addQuietly({ address: "box2/t3", name: "unseen-claude", kind: "claude", cwd: gammaOnBox2, parent: null });
      core.dropClients();
      await waitForGroups(read, (seen, where) => {
        expect({ t1: placeOf(seen, "m2:t1"), t2: placeOf(seen, "m2:t2"), t3: placeOf(seen, "m2:t3") }, `断开后：${where}`)
          .toEqual({ t1: alphaPlace, t2: alphaPlace, t3: "other" });
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
