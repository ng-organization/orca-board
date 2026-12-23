// 交办人有新对话时的防抖合并推送：只推给有活跃成员且连着的远端设备，持续来消息也不会一直拖着不推。
// 假设备：dev-a（Linux）、dev-d（Darwin）连着且活跃；dev-b 连着但空闲；dev-c 有成员但断线；m1 是主控机本机。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeFleet, type DeviceSpec } from "../testing/work-group-quote-fleet-test-fixture.ts";
import { chunkBytes, expectSynced, makeQuoteSync, makeSnap } from "./work-group-quote-sync-test-fixture.ts";

const DEFAULT_DEBOUNCE_MS = 60_000;
const FLEET: Readonly<Record<string, DeviceSpec>> = {
  "dev-a": { os: "Linux" },
  "dev-d": { os: "Darwin" },
  "dev-b": { os: "Linux" },
  "dev-c": { os: "Linux", state: "unreachable" },
};

async function flushMicrotasks(rounds = 64): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("窗口内连续 5 次新对话通知只导出一次、推一次，且只推给活跃且连着的远端设备（默认 60 秒）", async () => {
  const fleet = new FakeFleet(FLEET);
  const h = makeQuoteSync(fleet, { active: ["m1", "dev-a", "dev-d", "dev-c"], snap: makeSnap(21) });
  for (let i = 0; i < 5; i += 1) {
    h.svc.notifyOwnerConversationUpdated();
    await vi.advanceTimersByTimeAsync(2_000);
  }
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.exports.count, "nothing exported inside the debounce window").toBe(0);
  expect(chunkBytes(fleet.device("dev-a")) + chunkBytes(fleet.device("dev-d"))).toBe(0);

  await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_MS);
  await vi.waitFor(() => {
    expectSynced(fleet.device("dev-a"), h.snap, h.clock.now);
    expectSynced(fleet.device("dev-d"), h.snap, h.clock.now);
  });
  const ino = expectSynced(fleet.device("dev-a"), h.snap, h.clock.now).snapshot.ino;

  await vi.advanceTimersByTimeAsync(5 * DEFAULT_DEBOUNCE_MS);
  expect(h.exports.count, "five notifications merged into one export").toBe(1);
  expect(expectSynced(fleet.device("dev-a"), h.snap, h.clock.now).snapshot.ino, "pushed only once").toBe(ino);
  expect(fleet.device("dev-b").attempts, "idle device untouched").toBe(0);
  expect(fleet.device("dev-c").attempts, "disconnected device untouched").toBe(0);
  expect(fleet.violations, "the hub (m1) is never a push target").toEqual([]);
});

it("防抖窗口可注入：最后一次通知后满窗口才推；窗口过后的新通知再合并成下一次推送", async () => {
  const fleet = new FakeFleet(FLEET);
  const h = makeQuoteSync(fleet, { active: ["dev-a"], snap: makeSnap(1), deps: { debounceMs: 500, maxWaitMs: 1_500 } });
  for (const round of [1, 2]) {
    h.snap = makeSnap(round);
    h.clock.now += 90_000;
    for (const gap of [100, 100, 499]) {
      h.svc.notifyOwnerConversationUpdated();
      await vi.advanceTimersByTimeAsync(gap);
    }
    await flushMicrotasks();
    expect(h.exports.count, `round ${String(round)}: still inside the window`).toBe(round - 1);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(h.exports.count, `round ${String(round)}: merged into one export`).toBe(round);
    expectSynced(fleet.device("dev-a"), h.snap, h.clock.now);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.exports.count, `round ${String(round)}: nothing extra afterwards`).toBe(round);
  }
});

it("通知一直不断时，到最长等待时间也强制推一次，不会饿死", async () => {
  const fleet = new FakeFleet(FLEET);
  const h = makeQuoteSync(fleet, { active: ["dev-a"], snap: makeSnap(20), deps: { debounceMs: 500, maxWaitMs: 1_000 } });
  for (const round of [1, 2]) {
    for (let i = 0; i < 10; i += 1) {
      h.svc.notifyOwnerConversationUpdated();
      await vi.advanceTimersByTimeAsync(i === 9 ? 99 : 100);
    }
    await flushMicrotasks();
    expect(h.exports.count).toBe(round - 1);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(h.exports.count).toBe(round);
    expectSynced(fleet.device("dev-a"), h.snap, h.clock.now);
  }
});

it("没有活跃的远端成员（只有主控机、断线设备、空闲设备）：不导出也不推送", async () => {
  const fleet = new FakeFleet(FLEET);
  const h = makeQuoteSync(fleet, { active: ["m1", "dev-c"] });
  h.svc.notifyOwnerConversationUpdated();
  h.svc.notifyOwnerConversationUpdated();
  await vi.advanceTimersByTimeAsync(3 * DEFAULT_DEBOUNCE_MS);
  expect(h.exports.count).toBe(0);
  expect([...fleet.devices.values()].map((dev) => dev.attempts)).toEqual([0, 0, 0, 0]);
  expect(fleet.violations).toEqual([]);
});

it("某次推送中途抛错后，下一次通知照常推送", async () => {
  const fleet = new FakeFleet(FLEET);
  let throwNow = true;
  const now = (): number => {
    if (!throwNow) return 1_766_900_000_000;
    throwNow = false;
    throw new Error("boom in clock");
  };
  const h = makeQuoteSync(fleet, { active: ["dev-a"], deps: { debounceMs: 200, now } });
  h.svc.notifyOwnerConversationUpdated();
  await vi.advanceTimersByTimeAsync(300);
  expect(fleet.device("dev-a").fs.files()).toEqual([]);

  h.svc.notifyOwnerConversationUpdated();
  await vi.advanceTimersByTimeAsync(300);
  await vi.waitFor(() => expectSynced(fleet.device("dev-a"), h.snap, 1_766_900_000_000));
});

it("关掉服务后，防抖中的和之后的通知都不再导出；重复关不报错", async () => {
  const h = makeQuoteSync(new FakeFleet(FLEET), { active: ["dev-a"], deps: { debounceMs: 1_000 } });
  h.svc.notifyOwnerConversationUpdated();
  h.svc.dispose();
  h.svc.notifyOwnerConversationUpdated();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.exports.count).toBe(0);
  h.svc.close();
});
