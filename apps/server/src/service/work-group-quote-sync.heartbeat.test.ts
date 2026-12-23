// 主控机周期心跳：远端快照是最新的就只刷心跳；旧了、坏了先补传再刷；导出不了就不刷，绝不让旧快照看着像新的。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeFleet } from "../testing/work-group-quote-fleet-test-fixture.ts";
import {
  chunkBytes, ensureOk, expectSafeTransfers, expectSynced, makeQuoteSync, makeSnap, REFUSED,
} from "./work-group-quote-sync-test-fixture.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("只刷新活跃远端设备元数据里的 lastHubHeartbeatMs，不重传快照；空闲、断线设备和主控机都不碰", async () => {
  const fleet = new FakeFleet({ "dev-a": { os: "Linux" }, "dev-b": { os: "Linux" }, "dev-c": { state: "unreachable" } });
  const h = makeQuoteSync(fleet, { active: ["dev-a", "dev-c", "m1"] });
  await ensureOk(h, "dev-a", "dev-b");
  const [devA, devB] = [fleet.device("dev-a"), fleet.device("dev-b")];
  const syncedAt = h.clock.now;
  const before = expectSynced(devA, h.snap, syncedAt);
  const sent = chunkBytes(devA);
  const attemptsB = devB.attempts;

  h.clock.now += 30_000;
  await expect(h.svc.sendHubHeartbeat()).resolves.toEqual({ ok: true });

  const after = expectSynced(devA, h.snap, h.clock.now);
  expect(after.snapshot.ino, "snapshot not re-sent").toBe(before.snapshot.ino);
  expect(chunkBytes(devA), "no snapshot bytes on heartbeat").toBe(sent);
  expect(after.meta.ino, "metadata replaced atomically").not.toBe(before.meta.ino);
  expectSynced(devB, h.snap, syncedAt);
  expect(devB.attempts, "idle device gets no heartbeat").toBe(attemptsB);
  expect(fleet.device("dev-c").attempts).toBe(0);
  expect(fleet.violations).toEqual([]);
});

it("设备断线时错过了推送：重连后的心跳先补传最新快照，再刷心跳", async () => {
  const fleet = new FakeFleet({ "dev-a": { os: "Linux" }, "dev-b": { os: "Darwin" } });
  const h = makeQuoteSync(fleet, { active: ["dev-a", "dev-b"], deps: { debounceMs: 500 } });
  await ensureOk(h, "dev-a", "dev-b");
  const devA = fleet.device("dev-a");
  const oldSnap = h.snap;
  const oldHeartbeat = h.clock.now;
  const old = expectSynced(devA, oldSnap, oldHeartbeat);

  devA.state = "unreachable";
  h.snap = makeSnap(2, 128 * 1024);
  h.clock.now += 10_000;
  h.svc.notifyOwnerConversationUpdated();
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expectSynced(fleet.device("dev-b"), h.snap, h.clock.now));
  expectSynced(devA, oldSnap, oldHeartbeat);

  devA.state = "connected";
  h.clock.now += 30_000;
  const sentBefore = chunkBytes(devA);
  await expect(h.svc.sendHubHeartbeat()).resolves.toEqual({ ok: true });
  const updated = expectSynced(devA, h.snap, h.clock.now);
  expect(updated.snapshot.ino).not.toBe(old.snapshot.ino);
  expect(chunkBytes(devA)).toBeGreaterThan(sentBefore);
  expectSafeTransfers(devA, updated);
});

it("导出失败时心跳报失败、远端心跳不动；防抖窗口还没到，心跳也先同步新对话", async () => {
  const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
  const h = makeQuoteSync(fleet, { active: ["dev-a"], snap: makeSnap(10) });
  await ensureOk(h, "dev-a");
  const syncedHeartbeat = h.clock.now;

  h.exports.failure = new Error("export unavailable");
  h.clock.now += 15_000;
  expect(await h.svc.sendHubHeartbeat()).toEqual(REFUSED);
  expectSynced(fleet.device("dev-a"), h.snap, syncedHeartbeat);

  h.exports.failure = null;
  h.snap = makeSnap(11);
  h.clock.now += 15_000;
  h.svc.notifyOwnerConversationUpdated();
  await expect(h.svc.sendHubHeartbeat()).resolves.toEqual({ ok: true });
  expectSynced(fleet.device("dev-a"), h.snap, h.clock.now);
});

it("远端快照权限被放宽成 0644：心跳时重传成 0600 的新文件", async () => {
  const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
  const h = makeQuoteSync(fleet, { active: ["dev-a"] });
  const dev = fleet.device("dev-a");
  await ensureOk(h, "dev-a");
  const initial = expectSynced(dev, h.snap, h.clock.now);

  dev.fs.chmod(initial.snapshot.path, 0o644);
  h.clock.now += 10_000;
  await expect(h.svc.sendHubHeartbeat()).resolves.toEqual({ ok: true });
  const repaired = expectSynced(dev, h.snap, h.clock.now);
  expect(repaired.snapshot.mode & 0o7777).toBe(0o600);
  expect(repaired.snapshot.ino).not.toBe(initial.snapshot.ino);
  expectSafeTransfers(dev, repaired);
});
