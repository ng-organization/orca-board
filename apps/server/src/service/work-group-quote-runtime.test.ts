// 看板服务按本机 owner-quote.sqlite 的 write_gen 缓存原话快照：原话库没变时连续派发不再重新导出整库快照、远端只刷新心跳；
// 原话库一变（或被重建）立刻导出新快照并同步。系统临时目录用 TMPDIR 临时指到一个空目录来观察。
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildQuotes, createQuoteRuntimeHarness, expectedLocalSnapshotSha, readRemoteState, readWriteGen, REMOTE, resyncOwnerQuotes,
  runQuoteRuntimeCleanups, withIsolatedSystemTmpdir, writeTranscript,
} from "./work-group-quote-runtime-test-fixture.ts";

afterEach(runQuoteRuntimeCleanups);

describe("原话库没变时不重复导出快照", () => {
  it("首次派发导出快照并写到远端；write_gen 不变时连续派发与心跳不在系统临时目录生成快照文件，远端只刷新心跳元数据", async () => {
    const h = createQuoteRuntimeHarness();
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const first = readRemoteState(h, "first dispatch");
    expect(first.snapshotSha256, "first dispatch syncs the current local snapshot").toBe(
      expectedLocalSnapshotSha(h, "initial"),
    );
    expect(first.lastHubHeartbeatMs).toBe(h.clock.now);
    const genBefore = readWriteGen(h.dbPath);
    const chunkWritesBefore = h.dev.chunkWrites;
    const heartbeats: number[] = [];

    const probe = await withIsolatedSystemTmpdir(h.root, async () => {
      for (let round = 0; round < 3; round += 1) {
        h.clock.now += 10_000;
        await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE), `dispatch round ${String(round)}`).resolves.toEqual({ ok: true });
        heartbeats.push(h.clock.now);
        h.clock.now += 10_000;
        await expect(h.svc.sendHubHeartbeat(), `heartbeat round ${String(round)}`).resolves.toEqual({ ok: true });
        heartbeats.push(h.clock.now);
      }
    });

    expect(readWriteGen(h.dbPath), "precondition: owner-quote write_gen did not change").toBe(genBefore);
    expect(probe.after.entries, `nothing left in system temp dir ${probe.dir}`).toEqual([]);
    expect(
      probe.after.mtimeNs,
      "no snapshot file/dir was created (even transiently) in the system temp dir while write_gen was unchanged",
    ).toBe(probe.before.mtimeNs);

    const settled = readRemoteState(h, "after unchanged rounds");
    expect(settled.snapshotSha256).toBe(first.snapshotSha256);
    expect(settled.lastHubHeartbeatMs, "remote heartbeat metadata refreshed by the last call").toBe(heartbeats.at(-1));
    expect(settled.snapshotIno, "remote snapshot file was not replaced").toBe(first.snapshotIno);
    expect(h.dev.chunkWrites, "no snapshot body was re-uploaded").toBe(chunkWritesBefore);
  });
});

describe("原话库变了立刻同步最新快照", () => {
  it("owner-quote.sqlite 更新使 write_gen 递增后，下一次派发立即导出新快照并把新 snapshotSha256 与快照文件同步到远端", async () => {
    const h = createQuoteRuntimeHarness();
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const first = readRemoteState(h, "first dispatch");
    const genBefore = readWriteGen(h.dbPath);

    writeTranscript(h.claudeRoot, "session-b", buildQuotes(20, "b"));
    resyncOwnerQuotes(h);
    expect(readWriteGen(h.dbPath), "precondition: updating owner quotes bumps write_gen").toBeGreaterThan(genBefore);
    const expectedSha = expectedLocalSnapshotSha(h, "updated");
    expect(expectedSha, "precondition: new quotes change the snapshot digest").not.toBe(first.snapshotSha256);
    const chunkWritesBefore = h.dev.chunkWrites;

    h.clock.now += 1_000;
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const updated = readRemoteState(h, "after update");
    expect(updated.snapshotSha256, "remote now carries the latest snapshot digest").toBe(expectedSha);
    expect(updated.lastHubHeartbeatMs).toBe(h.clock.now);
    expect(updated.snapshotBytes.equals(first.snapshotBytes), "remote snapshot file content was replaced").toBe(false);
    expect(h.dev.chunkWrites, "the new snapshot body was uploaded").toBeGreaterThan(chunkWritesBefore);

    h.clock.now += 1_000;
    await expect(h.svc.sendHubHeartbeat()).resolves.toEqual({ ok: true });
    expect(readRemoteState(h, "heartbeat after update").snapshotSha256).toBe(expectedSha);
  });

  it("原话库被删掉重建（新 hash_key，write_gen 与旧库相同）时不误用旧快照缓存", async () => {
    const h = createQuoteRuntimeHarness();
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const first = readRemoteState(h, "first dispatch");
    const oldGen = readWriteGen(h.dbPath);

    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${h.dbPath}${suffix}`, { force: true });
    resyncOwnerQuotes(h);
    const db = new DatabaseSync(h.dbPath);
    try {
      db.prepare("UPDATE meta SET value = ? WHERE key = 'write_gen'").run(Buffer.from(String(oldGen), "utf8"));
    } finally {
      db.close();
    }
    expect(readWriteGen(h.dbPath), "precondition: rebuilt cache reports the same write_gen").toBe(oldGen);
    const expectedSha = expectedLocalSnapshotSha(h, "rebuilt");
    expect(expectedSha, "precondition: rebuilt cache (new hash_key) has a different snapshot digest").not.toBe(
      first.snapshotSha256,
    );

    h.clock.now += 1_000;
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const rebuilt = readRemoteState(h, "after rebuild");
    expect(rebuilt.snapshotSha256, "remote snapshot follows the rebuilt cache, not the stale cached export").toBe(
      expectedSha,
    );
  });
});

describe("什么时候不同步", () => {
  it("本机原话库不见了：拒派并写明原因，不拿缓存里的旧快照顶替，远端不动", async () => {
    const h = createQuoteRuntimeHarness();
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const before = readRemoteState(h, "first dispatch");
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${h.dbPath}${suffix}`, { force: true });
    h.clock.now += 1_000;
    const reason: unknown = expect.stringContaining("owner-quote index database is missing");
    expect(await h.svc.ensureMachineQuoteSnapshot(REMOTE)).toEqual({ ok: false, reason });
    expect(readRemoteState(h, "after refusal")).toEqual(before);
  });

  it("主控机本机的、已结束的、没有角色标签的终端都不算活跃的远端成员：心跳不碰远端", async () => {
    const h = createQuoteRuntimeHarness([{ address: "w1" }, { state: "finished" }, { labels: { group: "wg-quote" } }]);
    await expect(h.svc.sendHubHeartbeat()).resolves.toEqual({ ok: true });
    expect(h.dev.attempts).toBe(0);
  });
});
