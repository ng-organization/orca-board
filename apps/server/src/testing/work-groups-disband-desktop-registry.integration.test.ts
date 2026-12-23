// 验收测试：工作组解散时从桌面工人注册表里去掉这次收掉的工作目录（标准 1、2、3、5、6、7）。并发与占锁（标准 4）见同名 .concurrency 文件。
// 黑盒：真后台 + 假 herdr-core（命令在临时目录里真跑）+ 真 git 仓库，只经 POST /work-groups/{groupId}/disband 触发，看注册表文件内容。
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { startServer } from "../index.ts";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import { bootRegistry, contentWithout, createRegistryHarness, disbandGroupWith, registryContent } from "./work-groups-disband-desktop-registry-test-fixture.ts";

afterEach(runCleanups);

const DONE = "feat/done";
const GONE = "feat/gone";
const DIRTY = "feat/dirty";
const BACK = "feat/back";

it("标准1：removed 与 already_absent 的工作目录从注册表去掉，其余条目、未知字段、version 原样保留", async () => {
  const h = await createRegistryHarness({ m1: [DONE, GONE] });
  const done = h.m1.world.worktreePath(DONE);
  const gone = h.m1.world.worktreePath(GONE);
  rmSync(gone, { recursive: true });
  const before = h.m1.seed([done, h.m1.world.repoPath, gone, join(h.m1.dir, "someone-else")]);
  const server = await bootRegistry(h);
  const statuses = await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE }, { host: h.m1, branch: GONE }]);
  expect(statuses).toEqual({ [done]: "removed", [gone]: "already_absent" });
  expect(registryContent(h.m1.raw())).toEqual(contentWithout(before, [done, gone]));
});

it("标准2：dirty_preserved、收完后磁盘上又在的目录、不是这次收掉的死条目都保留，只去掉真收掉的那条", async () => {
  const h = await createRegistryHarness({ m1: [DONE, DIRTY, BACK] });
  const [done, dirty, back] = [DONE, DIRTY, BACK].map((branch) => h.m1.world.worktreePath(branch));
  if (done === undefined || dirty === undefined || back === undefined) throw new Error("fixture lost a worktree path");
  h.m1.world.makeDirty(DIRTY);
  h.fleet.afterWorktreeRemove = (path) => { if (path === back) mkdirSync(back); };
  const before = h.m1.seed([done, dirty, back, join(h.m1.dir, "dead-but-not-ours")]);
  const server = await bootRegistry(h);
  const statuses = await disbandGroupWith(h, server, [DONE, DIRTY, BACK].map((branch) => ({ host: h.m1, branch })));
  expect(statuses).toEqual({ [done]: "removed", [dirty]: "dirty_preserved", [back]: "removed" });
  expect(registryContent(h.m1.raw())).toEqual(contentWithout(before, [done]));
});

it("标准3：登记的工作目录经过符号链接、注册表存真实路径时也认得出（删完后连链接都没了也一样）", async () => {
  const h = await createRegistryHarness({ m1: [DONE, GONE] });
  const done = h.m1.world.worktreePath(DONE);
  const gone = h.m1.world.worktreePath(GONE);
  const [lostAlias, keptAlias] = [join(h.m1.dir, "alias-lost"), join(h.m1.dir, "alias-kept")];
  for (const alias of [lostAlias, keptAlias]) symlinkSync(dirname(done), alias);
  rmSync(gone, { recursive: true });
  const viaLost = done.replace(dirname(done), lostAlias);
  const viaKept = gone.replace(dirname(gone), keptAlias);
  h.fleet.afterWorktreeRemove = () => { rmSync(lostAlias); };
  const before = h.m1.seed([done, gone, h.m1.world.repoPath]);
  const server = await bootRegistry(h);
  const statuses = await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE, path: viaLost }, { host: h.m1, branch: GONE, path: viaKept }]);
  expect(statuses).toEqual({ [viaLost]: "removed", [viaKept]: "already_absent" });
  expect(existsSync(lostAlias), "前提：删完工作目录后链接已不在").toBe(false);
  expect(registryContent(h.m1.raw())).toEqual(contentWithout(before, [done, gone]));
});

it.each(["目录在、文件不在", "目录也不在"])("标准5：注册表不存在（%s）时不新建任何文件、不记 warn，别的机器照常剔除", async (kind) => {
  const h = await createRegistryHarness({ m1: [DONE], box2: [DONE] });
  const registryDir = dirname(h.m1.registryPath);
  if (kind === "目录在、文件不在") mkdirSync(registryDir);
  h.box2.seed([h.box2.world.worktreePath(DONE), h.box2.world.repoPath]);
  const server = await bootRegistry(h);
  await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE }, { host: h.box2, branch: DONE }]);
  expect(existsSync(registryDir) ? readdirSync(registryDir) : null, "m1 的注册表目录应跟解散前一样").toEqual(kind === "目录在、文件不在" ? [] : null);
  expect(h.warns, "没有注册表不算异常").toEqual([]);
  expect(h.box2.keys(), "box2 有注册表，应去掉收掉的那条").toEqual([h.box2.world.repoPath]);
});

it.each([
  ["不是 JSON", (key: string) => `not json: ${key}\n`],
  ["写了一半的 JSON", (key: string) => `{ "version": 3, "projects": { ${JSON.stringify(key)}: {`],
  ["顶层是数组", (key: string) => JSON.stringify([key])],
  ["没有 projects", (key: string) => JSON.stringify({ version: 3, workers: { [key]: {} } })],
  ["projects 是数组", (key: string) => JSON.stringify({ version: 3, projects: [key] })],
])("标准5：注册表内容不认识（%s）时一个字节都不改，记 warn，解散照样成功", async (kind, content) => {
  const h = await createRegistryHarness({ m1: [DONE] });
  const before = h.m1.seedRaw(content(h.m1.world.worktreePath(DONE)));
  const server = await bootRegistry(h);
  await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE }]);
  expect(h.m1.raw(), `${kind}：一个字节都不许改`).toBe(before);
  expect(h.warns, "内容不认识要记 warn").not.toEqual([]);
});

it.each(["throw", "exit", "timeout"] as const)("标准6：一台机器上的命令和写文件全部失败（%s）时解散照样成功，那份不动，别的机器照常剔除", async (mode) => {
  const h = await createRegistryHarness({ m1: [DONE], box2: [DONE] });
  const before = h.m1.seed([h.m1.world.worktreePath(DONE)]);
  h.box2.seed([h.box2.world.worktreePath(DONE), h.box2.world.repoPath]);
  h.fleet.failure = { machine: "m1", mode };
  const server = await bootRegistry(h);
  await disbandGroupWith(h, server, [{ host: h.m1, branch: DONE }, { host: h.box2, branch: DONE }]);
  expect(h.m1.raw(), "herdr-core 那边全失败，后台也不许自己用本机文件接口去改").toBe(before);
  expect(h.box2.keys()).toEqual([h.box2.world.repoPath]);
});

it("标准7：远端机器上的工作目录只改远端那一份；注入了路径就不碰家目录下的默认那份", async () => {
  const h = await createRegistryHarness({ box2: [DONE] });
  const done = h.box2.world.worktreePath(DONE);
  const hubBefore = h.m1.seed([done]);
  const homes = [h.m1, h.box2].map((host) => ({ host, before: host.seed([done], host.defaultPath) }));
  h.box2.seed([done, h.box2.world.repoPath]);
  const server = await bootRegistry(h);
  await disbandGroupWith(h, server, [{ host: h.box2, branch: DONE }]);
  expect(h.box2.keys()).toEqual([h.box2.world.repoPath]);
  expect(h.m1.raw(), "主控机那一份不动").toBe(hubBefore);
  for (const { host, before } of homes) expect(host.raw(host.defaultPath), `${host.name} 家目录下的默认那份不动`).toBe(before);
});

it("标准7：没注入路径时，隔离的后台不碰任何机器家目录下的注册表；正式的后台改各台机器家目录下的那份", async () => {
  const h = await createRegistryHarness({});
  const hosts = [h.m1, h.box2];
  // 只看改的是哪一份注册表：登记的都是本来就不在的目录（already_absent），不必建真仓库。
  const absent = (name: string) => hosts.map((host) => ({ host, branch: `feat/${name}`, path: join(host.dir, name), repoPath: host.dir }));
  const before = hosts.map((host) => host.seed([join(host.dir, "first"), join(host.dir, "second")], host.defaultPath));
  const isolated = await bootRegistry(h, false);
  await disbandGroupWith(h, isolated, absent("first"));
  await isolated.stop();
  expect(hosts.map((host) => host.raw(host.defaultPath)), "隔离的后台不许碰家目录下的那份").toEqual(before);

  const tailscale = join(h.m1.dir, "tailscale");
  writeFileSync(tailscale, "#!/bin/sh\nexit 1\n", { encoding: "utf8", mode: 0o755 });
  const normal = await startServer({
    configOptions: { env: { ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale }, homeDir: join(h.m1.dir, "home") }, boardDistDir: "", logger: h.logger,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    herdrClient: h.fleet.ports.client, herdrDispatch: h.fleet.ports.dispatch,
  });
  try {
    await disbandGroupWith(h, normal, absent("second"));
  } finally {
    await normal.stop();
  }
  expect(hosts.map((host) => host.keys(host.defaultPath)), "只去掉正式的后台这次收掉的那条").toEqual(hosts.map((host) => [join(host.dir, "first")]));
});
