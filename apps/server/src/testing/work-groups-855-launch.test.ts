// 验收测试：#855（#746 M1c-2）标准 4、5——跨机起角色终端（on + caller、绝不传 parent）、ADR 0026 终端标签、
// worktree 与成员登记进 owg-<groupId>，以及经 file.write 投放的凭证 / 单文件轻量 orca 与终端环境变量。
// 黑盒：真后台 + 假 herdr-core / 假设备，只看 terminal.run、file.write、machine.exec 的参数与主控机文档。
// herdr-core 0.1.23 的 file.write 不带权限参数，权限按假设备内存文件系统里最终的模式判（见 work-groups-855-fs-test-fixture.ts）。
import { posix } from "node:path";
import { CONTRACT_VERSION, WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { DEVICE_PATH, ORIGIN_URL } from "./work-groups-855-device-test-fixture.ts";
import {
  LEAD_ADDRESS, REMOTE, bootSpawn, createSpawnHarness, spawn, spawnOk, stagedAssets, startedRun, tokenStatus, workerBody,
  type SpawnHarness,
} from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

const WORKTREE = {
  originUrl: ORIGIN_URL, repoPath: "/srv/orca/repos/repo",
  worktreePath: "/srv/orca/worktrees/wg-855-a", branch: "feat/855-a", baseRef: "origin/main",
};

/** owg-<groupId> 的只读视图（新增的 worktree 路径字段经运行时读取）；文档本身另用契约 Schema 校验。 */
const RosterViewSchema = z.looseObject({
  members: z.array(z.looseObject({ terminalId: z.string(), address: z.string(), role: z.string() })),
  worktrees: z.array(z.looseObject({
    machineCode: z.string(), branch: z.string(), repoPath: z.string().optional(), worktreePath: z.string().optional(),
  })),
});

function rosterOf(h: SpawnHarness, groupId: string): z.infer<typeof RosterViewSchema> {
  const doc = h.core.readDoc(`owg-${groupId}`).value;
  const valid = WorkGroupRosterDocSchema.safeParse(doc);
  expect(valid.success, `owg-${groupId} 须仍过契约 WorkGroupRosterDocSchema：${valid.error?.message ?? ""}`).toBe(true);
  return RosterViewSchema.parse(doc);
}

async function spawnWorker(h: SpawnHarness, body: Readonly<Record<string, unknown>> = {}) {
  const booted = await bootSpawn(h, { roles: '[roles.worker]\naccount_alias = "agy-helium"\n' });
  const { groupId } = await startGroup(booted.server);
  const output = spawnOk(await spawn(booted.server, groupId, workerBody(body)), "spawn worker → box2");
  return { server: booted.server, groupId, output, run: startedRun(h) };
}

function modeOf(h: SpawnHarness, machine: string, path: string): number {
  const node = h.spawn.devices.fs.get(machine, path);
  if (node === undefined) throw new Error(`${machine}:${path} does not exist on the fake device`);
  return node.mode;
}

it("#855 标准4：派往远端时 terminal.run 传 on=box2 与 caller=主控机负责人终端地址，绝不传 parent；ADR 0026 标签齐全", async () => {
  const h = await createSpawnHarness();
  const { groupId, output, run } = await spawnWorker(h);
  expect(output.degradedToSameVendor).toBe(false);
  expect(h.spawn.runs).toHaveLength(1);
  expect({ on: run.params.on, caller: run.params.caller, parent: run.params.parent }).toEqual({ on: REMOTE, caller: LEAD_ADDRESS, parent: undefined });
  expect(run.params.labels).toMatchObject({
    group: groupId, "orca.role": "worker", "orca.provider": "agy", "orca.name": "wk-855",
    "orca.ticket": "855", "orca.model": "gemini-helium-high", "orca.account": "agy-helium",
  });
  expect(run.params.argv.length, "启动命令由角色表与 AI 程序表生成").toBeGreaterThan(0);
});

it("#855 标准4：派往本机 m1 时也传 caller=负责人地址、不传 parent，on 为空或 m1", async () => {
  const h = await createSpawnHarness();
  const { run } = await spawnWorker(h, { machine: "m1", name: "wk-local" });
  expect([undefined, "m1"]).toContain(run.params.on);
  expect({ caller: run.params.caller, parent: run.params.parent }).toEqual({ caller: LEAD_ADDRESS, parent: undefined });
  expect(run.params.labels?.["orca.name"]).toBe("wk-local");
});

it("#855 标准4：新成员写进 owg-<groupId> 花名册（地址指向新终端、角色为 worker）", async () => {
  const h = await createSpawnHarness();
  const { groupId, run } = await spawnWorker(h);
  const roster = rosterOf(h, groupId);
  const member = roster.members.find((m) => toAddress(m.address) === run.address || toAddress(m.terminalId) === run.address);
  expect(member, `owg-${groupId} 应登记 ${run.address}：${JSON.stringify(roster.members)}`).toBeDefined();
  expect(member?.role).toBe("worker");
});

it("#855 标准4：带 worktree 时先在 box2 准备 worktree、终端在其中起，并把 repoPath / worktreePath / branch / machineCode 登记进 owg-<groupId>", async () => {
  const h = await createSpawnHarness();
  const { groupId, run } = await spawnWorker(h, { worktree: WORKTREE });
  expect(h.spawn.devices.execsWith(REMOTE, "worktree", "add", WORKTREE.worktreePath).length, "须在 box2 上 git worktree add").toBeGreaterThan(0);
  expect(h.spawn.devices.execsWith("m1", "worktree", "add")).toEqual([]);
  expect(run.params.cwd).toBe(WORKTREE.worktreePath);
  const roster = rosterOf(h, groupId);
  const entry = roster.worktrees.find((w) => w.worktreePath === WORKTREE.worktreePath);
  expect(entry).toMatchObject({ branch: WORKTREE.branch, repoPath: WORKTREE.repoPath, worktreePath: WORKTREE.worktreePath });
  expect(entry?.machineCode, "登记的是远端设备代号").not.toBe("m1");
});

it("#855 标准5：经 file.write 往 box2 投放 0600 凭证（RestrictedCredentialFileSchema，含 token 与 backendUrl），落盘前所在目录已私有", async () => {
  const h = await createSpawnHarness();
  const { server, run } = await spawnWorker(h);
  const assets = stagedAssets(h, run);
  expect(assets.machine).toBe(REMOTE);
  expect(posix.dirname(assets.credential.path), "凭证与 orca 放在同一个角色私有目录").toBe(assets.dir);
  const credMode = modeOf(h, REMOTE, assets.credential.path);
  expect({ groupOther: credMode & 0o077, ownerRead: credMode & 0o400 }, `凭证权限 ${credMode.toString(8)}`).toEqual({ groupOther: 0, ownerRead: 0o400 });
  expect(assets.credential.parentMode, "写凭证时目录须已存在（不靠 file.write 顺手补出 0755 目录）").not.toBeNull();
  expect((assets.credential.parentMode ?? 0o777) & 0o077, "写凭证时目录须已是 0700").toBe(0);
  expect(modeOf(h, REMOTE, assets.dir) & 0o077, "投放目录最终也是 0700").toBe(0);
  expect(assets.backendUrl).toMatch(/^https?:\/\//u);
  expect(await tokenStatus(server, assets.token), "投放的凭证可用").toBe(200);
});

it("#855 标准5：同目录投放自包含的单文件 orca 可执行脚本，内嵌当前 CONTRACT_VERSION", async () => {
  const h = await createSpawnHarness();
  const { run } = await spawnWorker(h);
  const assets = stagedAssets(h, run);
  const text = assets.script.data.toString("utf8");
  expect(text.startsWith("#!"), "首行是 shebang").toBe(true);
  expect(text.split("\n")[0]).toMatch(/node/u);
  expect(text).toContain(CONTRACT_VERSION);
  const scriptMode = modeOf(h, REMOTE, assets.script.path);
  expect({ ownerExec: scriptMode & 0o100, othersWrite: scriptMode & 0o022 }, `orca 权限 ${scriptMode.toString(8)}`).toEqual({ ownerExec: 0o100, othersWrite: 0 });
});

it("#855 标准5：终端环境把投放目录前置进 PATH（后面接目标设备原有 PATH），注入 ORCA_API_URL、ORCA_TOKEN_FILE、ORCA_WORK_GROUP_ID、ORCA_ROLE", async () => {
  const h = await createSpawnHarness();
  const { groupId, run } = await spawnWorker(h);
  const assets = stagedAssets(h, run);
  const [first, ...rest] = assets.env.PATH.split(":");
  expect(first).toBe(assets.dir);
  expect(rest, "保留目标设备原有 PATH").toEqual(expect.arrayContaining(DEVICE_PATH.split(":")));
  expect(assets.env.PATH, "herdr-core 不展开变量，PATH 里不能留 $PATH 字样").not.toContain("$");
  expect(assets.env.ORCA_API_URL).toMatch(/^https?:\/\//u);
  expect(assets.env.ORCA_TOKEN_FILE).toBe(assets.credential.path);
  expect({ group: assets.env.ORCA_WORK_GROUP_ID, role: assets.env.ORCA_ROLE }).toEqual({ group: groupId, role: "worker" });
});
