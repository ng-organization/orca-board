// 原话快照怎么落到远端：分片（每片 ≤ 8 MiB）写临时文件、复验后原子换上；中途失败或复验不符不坏原有文件、不留残片。
import { describe, expect, it } from "vitest";
import { FakeFleet, type DeviceSpec } from "../testing/work-group-quote-fleet-test-fixture.ts";
import {
  CHUNK_LIMIT, ensureOk, expectSafeTransfers, expectSynced, makeQuoteSync, makeSnap, REFUSED,
} from "./work-group-quote-sync-test-fixture.ts";

const DEVICES: Readonly<Record<string, DeviceSpec>> = { "dev-mac": { os: "Darwin" }, "dev-linux": { os: "Linux" } };

describe("换新版快照", () => {
  it("最新导出摘要变了：重传新版，原子替换（目标文件 inode 换新）", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet, { snap: makeSnap(1) });
    const dev = fleet.device("dev-linux");
    await ensureOk(h, "dev-linux");
    const first = expectSynced(dev, h.snap, h.clock.now);

    h.snap = makeSnap(2, 200 * 1024);
    h.clock.now += 5_000;
    await ensureOk(h, "dev-linux");

    const second = expectSynced(dev, h.snap, h.clock.now);
    expect(second.snapshot.path).toBe(first.snapshot.path);
    expect(second.snapshot.ino, "replaced by mv, not overwritten in place").not.toBe(first.snapshot.ino);
    expectSafeTransfers(dev, second);
  });

  it("远端复验摘要不符：拒派，不留临时文件、不留坏快照，元数据不宣称新摘要", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet, { snap: makeSnap(1) });
    const dev = fleet.device("dev-mac");
    await ensureOk(h, "dev-mac");
    const good = expectSynced(dev, h.snap, h.clock.now);
    const oldSnap = h.snap;

    h.snap = makeSnap(3);
    dev.faults.corruptChunkWrite = dev.chunkWrites + 1;
    expect(await h.svc.ensureMachineQuoteSnapshot("dev-mac")).toEqual(REFUSED);

    const paths = dev.fs.files().map((f) => f.path);
    expect(paths.every((p) => p === good.snapshot.path || p === good.meta.path), `leftovers: ${paths.join(", ")}`).toBe(true);
    const target = dev.fs.get(good.snapshot.path);
    expect(target === undefined || target.data.equals(oldSnap.data), "corrupted bytes must not stay as the snapshot").toBe(true);
    const meta = dev.fs.get(good.meta.path)?.data.toString("utf8") ?? "";
    expect(meta.includes(h.snap.sha), "metadata must not claim the unverified digest").toBe(false);
  });
});

describe("8 MiB 分片", () => {
  it.each([
    { label: "正好 8 MiB：一次写完，不拆片", machine: "dev-linux", extra: 0, sizes: [CHUNK_LIMIT], parts: false, assembled: [] },
    { label: "多 1 字节：拆成两片，远端拼好（一落地就是 0600）再换上", machine: "dev-mac", extra: 1, sizes: [CHUNK_LIMIT, 1], parts: true, assembled: [0o600] },
  ])("$label", async ({ machine, extra, sizes, parts, assembled }) => {
    const fleet = new FakeFleet(DEVICES);
    const dev = fleet.device(machine);
    const modes: (number | undefined)[] = [];
    const h = makeQuoteSync(fleet, {
      snap: makeSnap(30, CHUNK_LIMIT + extra),
      deps: {
        client: {
          listMachines: () => fleet.client.listMachines(),
          readFile: (params) => fleet.client.readFile(params),
          execOnMachine: async (params) => {
            const result = await fleet.client.execOnMachine(params);
            if (params.argv[0] === "sh") modes.push(dev.fs.get(params.argv[3] ?? "")?.mode);
            return result;
          },
        },
      },
    });
    await ensureOk(h, machine);

    const chunks = dev.writes.filter((w) => w.chunk);
    expect(chunks.map((w) => w.size)).toEqual(sizes);
    expect(chunks.map((w) => w.path.includes(".part-"))).toEqual(sizes.map(() => parts));
    expect(modes, "拼好的临时文件不等后面的 chmod，一建出来就只有自己能读").toEqual(assembled);
    expectSafeTransfers(dev, expectSynced(dev, h.snap, h.clock.now));
  });

  it("分片中途断开：拒派，清掉已写的临时分片，原有快照与元数据原样不动", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet, { snap: makeSnap(1) });
    const dev = fleet.device("dev-linux");
    await ensureOk(h, "dev-linux");
    const oldSnap = h.snap;
    const oldHeartbeat = h.clock.now;
    const old = expectSynced(dev, oldSnap, oldHeartbeat);

    h.snap = makeSnap(5, CHUNK_LIMIT + 2_048);
    h.clock.now += 10_000;
    const chunksBefore = dev.chunkWrites;
    dev.faults.failChunkWrite = chunksBefore + 2;
    expect(await h.svc.ensureMachineQuoteSnapshot("dev-linux")).toEqual(REFUSED);

    const kept = expectSynced(dev, oldSnap, oldHeartbeat);
    expect(kept.snapshot.ino, "original snapshot untouched").toBe(old.snapshot.ino);
    expect(dev.chunkWrites, "the second chunk was really attempted").toBe(chunksBefore + 2);
  });
});
