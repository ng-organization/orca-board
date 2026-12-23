// 原话纯哈希快照同步接进后台与远端派单。黑盒：真后台 + 假设备，本机原话索引库放在隔离家目录（quoteIndex: false 时缺失）；
// 只看 machine.exec / file.write / terminal.run 的先后（timeline，每步都记下当时 box2 有没有落定的快照）、
// box2 私有目录里的文件与 HTTP 结果。
//
// 测试约定：
// - 派往远端（box2）时，在建 worktree、起角色终端之前，box2 私有目录里已经落定一份纯哈希快照（0600，表只有 docs / meta / postings，
//   本机索引库的 files 表与路径 / inode 一律剥掉）；
// - 本机原话索引库缺失、或往 box2 同步失败时，派往 box2 硬拒（决定第 70 条），响应里说明是原话快照的原因；派本机 m1 不受影响、
//   也不做任何远端快照同步；
// - 撤销已配对设备、关服（server.stop()）时正常收尾：不抛错、不挂起。
import { ExchangePairingOutputSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { byCode, createPairingOk, exchangeNow } from "../device-pairing-test-fixture.ts";
import { revokeDevice } from "../device-revoke-test-fixture.ts";
import { okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { ORIGIN_URL } from "./work-groups-855-device-test-fixture.ts";
import { REMOTE, spawn, spawnOk, tokenStatus, workerBody } from "./work-groups-855-test-fixture.ts";
import type { TimelineEntry } from "./work-groups-910-core-test-fixture.ts";
import {
  AGY_MODELS, bootWiring, createWiringHarness, leftovers, NOTHING_LEFT, expectRejected, runWiringCleanups, sqliteTables,
  type WiringHarness,
} from "./work-groups-910-test-fixture.ts";

afterEach(async () => {
  await runWiringCleanups();
  await runCleanups();
});

const QUOTE_REASON = /quote|snapshot|原话/iu;
const WORKTREE = {
  originUrl: ORIGIN_URL, repoPath: "/srv/orca/repos/repo",
  worktreePath: "/srv/orca/worktrees/wg-quote", branch: "feat/quote", baseRef: "origin/main",
};

async function bootQuote(h: WiringHarness, quoteIndex = true) {
  const server = await bootWiring(h, { toml: AGY_MODELS, quoteIndex });
  const { groupId } = await startGroup(server);
  return { server, groupId };
}

/** 时间线上第一个对得上的步骤发生时，box2 上的快照是否已落定；没有这一步则为 undefined。 */
function quoteReadyAt(h: WiringHarness, pred: (entry: TimelineEntry) => boolean): boolean | undefined {
  return h.wiring.timeline.find(pred)?.quoteReady;
}

it("派本机 m1 不同步；派远端 box2 先把纯哈希快照落进私有目录（0600、只含 docs / meta / postings），再建 worktree、起角色终端；随后撤销配对设备、关服都正常收尾", async () => {
  const h = await createWiringHarness();
  const { server, groupId } = await bootQuote(h);
  const local = await spawn(server, groupId, workerBody({ machine: "m1", name: "wk-local" }));
  expect.soft(h.wiring.timeline.filter((e) => e.quote).map((e) => e.detail), "local spawn never syncs a remote snapshot").toEqual([]);

  const remote = await spawn(server, groupId, workerBody({ worktree: WORKTREE }));
  const snapshot = h.wiring.settledSnapshot();
  expect.soft(snapshot === undefined ? "no settled snapshot on box2" : snapshot.mode & 0o077, "snapshot is private").toBe(0);
  expect.soft(snapshot === undefined ? [] : sqliteTables(snapshot.data), "pure-hash snapshot strips the local files table").toEqual(["docs", "meta", "postings"]);
  const ready = {
    worktree: quoteReadyAt(h, (e) => e.kind === "exec" && e.machine === REMOTE && e.detail.includes("worktree add")),
    run: quoteReadyAt(h, (e) => e.kind === "run" && e.role && e.machine === REMOTE),
  };
  expect.soft(ready, "snapshot settled on box2 before worktree / terminal.run").toEqual({ worktree: true, run: true });
  expect.soft(h.wiring.quote.violations, "quote sync never touches the hub itself").toEqual([]);

  const pairing = await createPairingOk(server);
  const exchanged = ExchangePairingOutputSchema.parse(okJson(await exchangeNow(server, byCode(pairing.code)), "pairing.exchange"));
  expect.soft((await revokeDevice(server, exchanged.device.id, server.ownerToken)).status, "devices.revoke").toBe(200);
  expect.soft(await tokenStatus(server, server.ownerToken), "server keeps serving after the revoke").toBe(200);
  await expect.soft(server.stop(), "server.stop() settles without throwing (timers and queues are released)").resolves.toBeUndefined();
  spawnOk(local, "spawn worker → m1");
  spawnOk(remote, "spawn worker → box2");
});

it("本机原话索引库缺失 → 派往 box2 硬拒（决定第 70 条），不建 worktree、不起终端；派本机 m1 照常成功", async () => {
  const h = await createWiringHarness();
  const { server, groupId } = await bootQuote(h, false);
  const remote = await spawn(server, groupId, workerBody({ worktree: WORKTREE }));
  expect.soft(await leftovers(h, server), "missing local quote index").toEqual(NOTHING_LEFT);
  expect.soft(h.wiring.settledSnapshot(), "nothing reached box2").toBeUndefined();
  const local = await spawn(server, groupId, workerBody({ machine: "m1", name: "wk-local" }));
  expect.soft(h.wiring.roleRuns().map((r) => r.params.on ?? "m1")).toEqual(["m1"]);
  expectRejected(remote, "spawn worker → box2 without a local quote index", QUOTE_REASON);
  spawnOk(local, "spawn worker → m1");
});

it("往 box2 同步快照失败（私有目录写不进去）→ 硬拒派往 box2，不建 worktree、不起终端", async () => {
  const h = await createWiringHarness();
  h.wiring.quote.device(REMOTE).fs.faults.readOnlyHome = true;
  const { server, groupId } = await bootQuote(h);
  const remote = await spawn(server, groupId, workerBody({ worktree: WORKTREE }));
  expect.soft(await leftovers(h, server), "quote sync failure").toEqual(NOTHING_LEFT);
  expectRejected(remote, "spawn worker → box2 when quote sync fails", QUOTE_REASON);
});
