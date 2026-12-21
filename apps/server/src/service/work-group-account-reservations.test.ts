import { describe, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import {
  ACCOUNT_BOUND_RECLAIM_MS, ACCOUNT_SNAPSHOT_MAX_AGE_MS, ACCOUNT_UNBOUND_MAX_MS, AccountReservationRegistry,
  type AccountSnapshot,
} from "./work-group-account-reservations.ts";
import { withGroupSpawnLock } from "./work-group-spawn-lock.ts";

const T0 = Date.UTC(2026, 11, 21, 10, 0, 0);

function terminal(address: string): HerdrTerminal {
  return {
    address, name: address, parent: null, labels: { "orca.account": "agy-1" }, argv: [], cwd: "/work", state: "live",
    created_ms: T0, title: "", turn: 0, reported: true, status: { state: "idle" }, status_ms: T0,
  };
}

function snapshot(capturedAtMs: number, ...addresses: string[]): AccountSnapshot {
  return { capturedAtMs, terminals: addresses.map(terminal) };
}

function setup() {
  let nowMs = T0;
  const warnings: string[] = [];
  const registry = new AccountReservationRegistry(() => nowMs, { warn: (event) => { warnings.push(event); } });
  return { registry, warnings, advance: (ms: number) => { nowMs += ms; }, now: () => nowMs };
}

describe("#1148 账号保留句柄", () => {
  it("安全不变式：物理回收时长远大于快照最大可用年龄", () => {
    expect(ACCOUNT_BOUND_RECLAIM_MS).toBeGreaterThanOrEqual(ACCOUNT_SNAPSHOT_MAX_AGE_MS * 5);
  });

  it("未绑定保留算负载；release 只释放未绑定的保留", () => {
    const { registry } = setup();
    const unbound = registry.reserve("agy\u0000agy-1", "m1");
    expect(registry.countedAgainst(snapshot(T0))).toHaveLength(1);
    unbound.release();
    expect(registry.size()).toBe(0);
    const bound = registry.reserve("agy\u0000agy-1", "m1");
    bound.bind("t1");
    bound.release();
    expect(registry.size()).toBe(1);
  });

  it("按判定快照过滤：新快照含该终端才跳过，旧快照仍计入；第三组的新快照不会提前删掉保留", () => {
    const { registry, advance } = setup();
    const reservation = registry.reserve("agy\u0000agy-1", "m1");
    advance(500);
    reservation.bind("t1");
    const oldSnapshot = snapshot(T0);
    advance(500);
    const newSnapshot = snapshot(T0 + 1000, "t1");
    expect(registry.countedAgainst(newSnapshot)).toHaveLength(0);
    expect(registry.countedAgainst(oldSnapshot)).toHaveLength(1);
    expect(registry.size()).toBe(1);
  });

  it("绑定满 180 秒、或收到终端结束事件才物理回收", () => {
    const { registry, advance } = setup();
    const first = registry.reserve("agy\u0000agy-1", "m1");
    first.bind("t1");
    const second = registry.reserve("agy\u0000agy-2", "m1");
    second.bind("t2");
    advance(ACCOUNT_BOUND_RECLAIM_MS - 1);
    expect(registry.countedAgainst(snapshot(T0))).toHaveLength(2);
    registry.releaseAddress("t2");
    expect(registry.countedAgainst(snapshot(T0))).toHaveLength(1);
    advance(1);
    expect(registry.countedAgainst(snapshot(T0))).toHaveLength(0);
  });

  it("未绑定保留满 15 分钟自动清理并写告警", () => {
    const { registry, advance, warnings } = setup();
    registry.reserve("agy\u0000agy-1", "m1");
    advance(ACCOUNT_UNBOUND_MAX_MS - 1);
    expect(registry.countedAgainst(snapshot(T0))).toHaveLength(1);
    advance(1);
    expect(registry.countedAgainst(snapshot(T0))).toHaveLength(0);
    expect(warnings).toEqual(["account_reservation_unbound_expired"]);
  });
});

describe("#1148 同组互斥锁 withGroupSpawnLock", () => {
  it("同一工作组的任务严格一个接一个，前一个抛错不卡住后一个；不同组并行", async () => {
    const order: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = withGroupSpawnLock("wg-1-aaaaaa", async () => { order.push("first-start"); await firstGate; order.push("first-end"); throw new Error("boom"); });
    const second = withGroupSpawnLock("wg-1-aaaaaa", () => { order.push("second"); return Promise.resolve("ok"); });
    const other = await withGroupSpawnLock("wg-2-bbbbbb", () => { order.push("other"); return Promise.resolve("other"); });
    expect(other).toBe("other");
    expect(order).toEqual(["first-start", "other"]);
    releaseFirst();
    await expect(first).rejects.toThrow("boom");
    expect(await second).toBe("ok");
    expect(order).toEqual(["first-start", "other", "first-end", "second"]);
  });
});
