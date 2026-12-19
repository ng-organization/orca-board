// 验收测试：#874（#746 M3b）第 3、4、5 条——活跃工作组的防抖合并推送与主控机周期心跳、撤设备彻底清理、
// 端口 `this` 与零本机路径。待实现模块的公开契约写在 work-groups-874-quote-sync.test.ts 文件头。
// 假设备：dev-a（Linux）、dev-d（Darwin）连着且有活跃工作组成员；dev-b 连着但空闲；dev-c 有成员但断线；m1 是主控机本机。
import { homedir, userInfo } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { field } from "./work-groups-862-test-fixture.ts";
import {
  FakeFleet, FakeRemoteClient, FakeRemoteDispatch, type DeviceSpec,
} from "./work-groups-874-fleet-test-fixture.ts";
import { chunkBytes, expectSynced, makeQuoteSync, makeSnap, type QuoteSyncHarness } from "./work-groups-874-test-fixture.ts";

const DEBOUNCE_MS = 60_000;
const FLEET: Readonly<Record<string, DeviceSpec>> = {
  "dev-a": { os: "Linux" },
  "dev-d": { os: "Darwin" },
  "dev-b": { os: "Linux" },
  "dev-c": { os: "Linux", state: "unreachable" },
};
const ACTIVE: readonly string[] = ["m1", "dev-a", "dev-d", "dev-c"];

function notify(h: QuoteSyncHarness): void {
  h.fire("notifyOwnerConversationUpdated");
}

async function ensureOk(h: QuoteSyncHarness, machine: string): Promise<void> {
  await expect(h.call("ensureMachineQuoteSnapshot", machine)).resolves.toMatchObject({ ok: true });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("#874 验收 3：活跃工作组新对话防抖合并推送", () => {
  it("窗口内连续 5 次新对话通知只导出一次、推一次，且只推给活跃且 connected 的远端设备（默认 60 秒）", async () => {
    const fleet = new FakeFleet(FLEET);
    const h = await makeQuoteSync(fleet, { active: ACTIVE, snap: makeSnap(21) });
    for (let i = 0; i < 5; i += 1) {
      notify(h);
      await vi.advanceTimersByTimeAsync(2_000);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.exports.count, "nothing exported inside the debounce window").toBe(0);
    expect(chunkBytes(fleet.device("dev-a")) + chunkBytes(fleet.device("dev-d"))).toBe(0);

    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await vi.waitFor(() => {
      expectSynced(fleet.device("dev-a"), h.snap, h.clock.now);
      expectSynced(fleet.device("dev-d"), h.snap, h.clock.now);
    });
    const ino = expectSynced(fleet.device("dev-a"), h.snap, h.clock.now).snapshot.ino;

    await vi.advanceTimersByTimeAsync(5 * DEBOUNCE_MS);
    expect(h.exports.count, "five notifications merged into one export").toBe(1);
    expect(expectSynced(fleet.device("dev-a"), h.snap, h.clock.now).snapshot.ino, "pushed only once").toBe(ino);
    expect(fleet.device("dev-b").attempts, "idle device untouched").toBe(0);
    expect(fleet.device("dev-c").attempts, "disconnected device untouched").toBe(0);
    expect(fleet.violations, "the hub (m1) is never a push target").toEqual([]);
  });

  it("防抖窗口可注入；窗口过后的新通知再合并成下一次推送", async () => {
    const fleet = new FakeFleet(FLEET);
    const h = await makeQuoteSync(fleet, { active: ["dev-a"], snap: makeSnap(1), extra: { debounceMs: 500 } });
    notify(h);
    notify(h);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expectSynced(fleet.device("dev-a"), h.snap, h.clock.now));
    expect(h.exports.count).toBe(1);

    h.snap = makeSnap(2);
    h.clock.now += 90_000;
    notify(h);
    notify(h);
    notify(h);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expectSynced(fleet.device("dev-a"), h.snap, h.clock.now));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.exports.count).toBe(2);
  });

});

describe("#874 验收 3：无活跃远端成员不推送；周期心跳只刷心跳", () => {
  it("没有活跃的远端成员（只有主控机、断线设备、空闲设备）：不导出也不推送", async () => {
    const fleet = new FakeFleet(FLEET);
    const h = await makeQuoteSync(fleet, { active: ["m1", "dev-c"] });
    notify(h);
    notify(h);
    await vi.advanceTimersByTimeAsync(3 * DEBOUNCE_MS);

    expect(h.exports.count).toBe(0);
    for (const name of Object.keys(FLEET)) expect(fleet.device(name).attempts, name).toBe(0);
    expect(fleet.violations).toEqual([]);
  });

  it("周期心跳只刷新活跃远端设备元数据里的 lastHubHeartbeatMs，不重传快照", async () => {
    const fleet = new FakeFleet(FLEET);
    const h = await makeQuoteSync(fleet, { active: ["dev-a", "dev-b", "dev-c", "m1"] });
    await ensureOk(h, "dev-a");
    await ensureOk(h, "dev-b");
    h.active.delete("dev-b");
    const devA = fleet.device("dev-a");
    const devB = fleet.device("dev-b");
    const beforeA = expectSynced(devA, h.snap, h.clock.now);
    const syncedAt = h.clock.now;
    const sentA = chunkBytes(devA);
    const attemptsB = devB.attempts;

    h.clock.now += 30_000;
    await h.call("sendHubHeartbeat");

    const afterA = expectSynced(devA, h.snap, h.clock.now);
    expect(afterA.snapshot.ino, "snapshot not re-sent").toBe(beforeA.snapshot.ino);
    expect(chunkBytes(devA), "no snapshot bytes on heartbeat").toBe(sentA);
    expect(afterA.meta.ino, "metadata replaced atomically").not.toBe(beforeA.meta.ino);
    expectSynced(devB, h.snap, syncedAt);
    expect(devB.attempts, "idle device gets no heartbeat").toBe(attemptsB);
    expect(fleet.device("dev-c").attempts).toBe(0);
    expect(fleet.violations).toEqual([]);
  });
});

describe("#874 验收 4：撤设备时立即删掉快照、心跳元数据与私有目录，并清掉本地状态", () => {
  it("removeMachineQuoteSnapshot 删干净；之后再派活会重新完整同步", async () => {
    const fleet = new FakeFleet(FLEET);
    const h = await makeQuoteSync(fleet, { active: ["dev-a"] });
    const dev = fleet.device("dev-a");
    await ensureOk(h, "dev-a");
    const layout = expectSynced(dev, h.snap, h.clock.now);

    await h.call("removeMachineQuoteSnapshot", "dev-a");

    expect(dev.fs.files().map((f) => f.path), "snapshot and metadata deleted").toEqual([]);
    expect(dev.fs.isDir(layout.dir), "private dir deleted").toBe(false);
    const sent = chunkBytes(dev);
    await ensureOk(h, "dev-a");
    expectSynced(dev, h.snap, h.clock.now);
    expect(chunkBytes(dev), "no stale 'already synced' memory").toBeGreaterThan(sent);
  });

  it("撤掉的设备不再收到还在防抖中的推送", async () => {
    const fleet = new FakeFleet(FLEET);
    const h = await makeQuoteSync(fleet, { active: ["dev-a", "dev-d"], snap: makeSnap(1) });
    await ensureOk(h, "dev-a");
    await ensureOk(h, "dev-d");
    h.snap = makeSnap(2);
    notify(h);
    await vi.advanceTimersByTimeAsync(10_000);

    await h.call("removeMachineQuoteSnapshot", "dev-a");
    const devA = fleet.device("dev-a");
    devA.listed = false;
    const attempts = devA.attempts;
    await vi.advanceTimersByTimeAsync(2 * DEBOUNCE_MS);

    await vi.waitFor(() => expectSynced(fleet.device("dev-d"), h.snap, h.clock.now));
    expect(devA.fs.files()).toEqual([]);
    expect(devA.attempts, "removed device is not contacted again").toBe(attempts);
    expect(fleet.violations).toEqual([]);
  });
});

function hubPaths(): readonly string[] {
  const out = [process.cwd(), homedir()];
  try {
    out.push(userInfo().homedir);
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
  return out.filter((p) => p.length > 1);
}

describe("#874 验收 5：端口保 this、零本机路径", () => {
  it("假端口是 class 实例：裸函数调用或浅拷贝都会坏，而服务整条流程照样走通", async () => {
    const fleet = new FakeFleet(FLEET);
    expect(fleet.client).toBeInstanceOf(FakeRemoteClient);
    expect(fleet.dispatch).toBeInstanceOf(FakeRemoteDispatch);
    const bare: unknown = Reflect.get(fleet.client, "execOnMachine");
    expect(typeof bare).toBe("function");
    const call: unknown = typeof bare === "function"
      ? Reflect.apply(bare, undefined, [{ machineName: "dev-a", argv: ["true"], timeoutSeconds: 5 }])
      : null;
    await expect(Promise.resolve(call)).rejects.toThrow(TypeError);
    const shallow = Object.fromEntries(Object.entries(fleet.dispatch));
    expect(field(shallow, "writeFile"), "a shallow copy loses the methods").toBeUndefined();

    const h = await makeQuoteSync(fleet, { active: ["dev-a"] });
    await ensureOk(h, "dev-a");
    notify(h);
    await vi.advanceTimersByTimeAsync(2 * DEBOUNCE_MS);
    h.clock.now += 1_000;
    await h.call("sendHubHeartbeat");
    expectSynced(fleet.device("dev-a"), h.snap, h.clock.now);
    await h.call("removeMachineQuoteSnapshot", "dev-a");
    expect(fleet.device("dev-a").fs.files()).toEqual([]);
    expect(fleet.violations).toEqual([]);
  });

  it("远端命令、写入路径、元数据里没有主控机本机路径；远端绝对路径都在该设备家目录下", async () => {
    const fleet = new FakeFleet(FLEET);
    const h = await makeQuoteSync(fleet, { active: ["dev-a", "dev-d"] });
    await ensureOk(h, "dev-a");
    await ensureOk(h, "dev-d");
    h.clock.now += 1_000;
    await h.call("sendHubHeartbeat");

    for (const name of ["dev-a", "dev-d"]) {
      const dev = fleet.device(name);
      const texts = [
        ...dev.execs.flat(),
        ...dev.writes.map((w) => w.path),
        ...dev.fs.files().filter((f) => f.data[0] === 0x7b).map((f) => f.data.toString("utf8")),
      ];
      for (const hub of hubPaths()) expect(texts.filter((t) => t.includes(hub)), `hub path ${hub} leaked to ${name}`).toEqual([]);
      const absolute = texts.flatMap((t) => [...t.matchAll(/(?:^|[\s'"=:])(\/[^\s'";&|]+)/gu)].map((m) => m[1] ?? ""));
      const foreign = absolute.filter((p) => !p.startsWith(`${dev.fs.home}/`) && !/^\/(?:dev\/null|(?:usr\/)?s?bin\/\w+)$/u.test(p));
      expect(foreign, `${name}: absolute paths outside the device home`).toEqual([]);
    }
  });
});
