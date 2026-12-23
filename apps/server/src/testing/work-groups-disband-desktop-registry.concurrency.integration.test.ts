// 验收测试：解散时剔除桌面工人注册表的死条目——标准 4（替换是原子的、不丢别人的写入、占锁时有限次重试）。
// 时机全部做成必现：外部脚本由夹具在「两条命令之间」「替换前一刻」「被测命令来拿锁时」放进来，不靠碰运气。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  bootRegistry, contentWithout, createRegistryHarness, disbandGroupWith, registryContent, waitForMark, type RegistryHarness,
} from "./work-groups-disband-desktop-registry-test-fixture.ts";

afterEach(runCleanups);

const DONE = "feat/done";

async function setUp(): Promise<{ readonly h: RegistryHarness; readonly done: string; readonly kept: string; readonly added: string; readonly before: string }> {
  const h = await createRegistryHarness({ m1: [DONE] });
  const done = h.m1.world.worktreePath(DONE);
  const kept = h.m1.world.repoPath;
  return { h, done, kept, added: join(h.m1.dir, "added-by-external"), before: h.m1.seed([done, kept]) };
}

it("标准4：替换前一刻外部脚本来加新条目，死条目没了、新条目还在", async () => {
  const { h, kept, added } = await setUp();
  h.m1.mark("arm-replace", added);
  const server = await bootRegistry(h);
  await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE }]);
  expect(h.m1.marked("replace-fired"), "没看到对注册表的改名替换（mv 或 python 的 os.replace / os.rename）").toBe(true);
  await waitForMark(h.m1, "writer-done");
  expect(h.m1.keys()).toEqual([added, kept].sort());
});

it("标准4：后台的几条命令之间外部脚本加了新条目，死条目没了、新条目还在", async () => {
  const { h, kept, added } = await setUp();
  h.fleet.addBetweenCommands.push(`${added}-1`, `${added}-2`);
  const server = await bootRegistry(h);
  await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE }]);
  expect(h.fleet.added, "后台没有对注册表跑过命令").not.toEqual([]);
  expect(h.m1.keys()).toEqual([...h.fleet.added, kept].sort());
});

it("标准4：改名替换而不是就地改写，旧文件的内容不变", async () => {
  const { h, done, before } = await setUp();
  const original = h.m1.linkOriginal();
  const server = await bootRegistry(h);
  await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE }]);
  expect(registryContent(h.m1.raw())).toEqual(contentWithout(before, [done]));
  expect(readFileSync(original, "utf8"), "就地改写会让正在读的人看到半截内容").toBe(before);
});

it("标准4：锁一时被占着，等对方加完新条目放手后重读再改，两边都不丢", async () => {
  const { h, kept, added } = await setUp();
  const holder = h.m1.runWriter("hold", added);
  await waitForMark(h.m1, "lock-held");
  const server = await bootRegistry(h);
  await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE }]);
  expect(h.m1.marked("lock-attempted"), "没看到来拿 gemini-ui.lock（python 的 fcntl.flock，或 lockf / flock 命令）").toBe(true);
  await holder;
  expect(h.m1.keys()).toEqual([added, kept].sort());
});

it("标准4：锁一直拿不到就放弃这次——不无限等、注册表不动、记 warn，解散照样成功", async () => {
  const { h, before } = await setUp();
  const holder = h.m1.runWriter("hold", "");
  await waitForMark(h.m1, "lock-held");
  const server = await bootRegistry(h);
  try {
    await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE }]);
  } finally {
    h.m1.mark("release-lock");
    await holder;
  }
  expect(h.m1.raw()).toBe(before);
  expect(h.warns, "放弃时要记 warn").not.toEqual([]);
});
