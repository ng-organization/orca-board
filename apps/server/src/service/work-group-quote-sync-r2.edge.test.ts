import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { FakeFleet } from "../testing/work-groups-874-fleet-test-fixture.ts";
import { chunkBytes, expectSafeTransfers, expectSynced, makeSnap } from "../testing/work-groups-874-test-fixture.ts";
import {
  createWorkGroupQuoteSync,
  type ExportedQuoteSnapshot,
  type WorkGroupQuoteSync,
  type WorkGroupQuoteSyncDeps,
} from "./work-group-quote-sync.ts";

async function flushMicrotasks(rounds = 64): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
} {
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (err: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function makeHarness(options: {
  readonly fleet: FakeFleet;
  readonly snap?: ReturnType<typeof makeSnap>;
  readonly active?: readonly string[];
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
}): {
  readonly svc: WorkGroupQuoteSync;
  readonly state: { snap: ReturnType<typeof makeSnap>; now: number; exports: number };
} {
  const state = { snap: options.snap ?? makeSnap(100), now: 1_766_500_000_000, exports: 0 };
  const deps: WorkGroupQuoteSyncDeps = {
    client: options.fleet.client,
    dispatch: options.fleet.dispatch,
    exportSnapshot: (): Promise<ExportedQuoteSnapshot> => {
      state.exports += 1;
      return Promise.resolve({ snapshotSha256: state.snap.sha, data: Buffer.from(state.snap.data) });
    },
    listActiveMemberMachines: () => Promise.resolve(options.active ?? []),
    now: () => state.now,
    ...(options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}),
    ...(options.maxWaitMs !== undefined ? { maxWaitMs: options.maxWaitMs } : {}),
  };
  return { svc: createWorkGroupQuoteSync(deps), state };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("R2 fix 1: sendHubHeartbeat never keeps a stale snapshot alive", () => {
  it("syncs the latest snapshot before updating heartbeat after a device missed a debounced push while offline", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" }, "dev-b": { os: "Darwin" } });
    const { svc, state } = makeHarness({ fleet, snap: makeSnap(1), active: ["dev-a", "dev-b"], debounceMs: 500 });
    await expect(svc.ensureMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });
    await expect(svc.ensureMachineQuoteSnapshot("dev-b")).resolves.toEqual({ ok: true });
    const oldSnap = state.snap;
    const oldDevA = expectSynced(fleet.device("dev-a"), oldSnap, state.now);
    const oldHeartbeat = state.now;

    // dev-a disconnects while owner publishes a new conversation snapshot.
    fleet.device("dev-a").state = "unreachable";
    state.snap = makeSnap(2, 128 * 1024);
    state.now += 10_000;
    svc.notifyOwnerConversationUpdated();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expectSynced(fleet.device("dev-b"), state.snap, state.now);
    });
    expectSynced(fleet.device("dev-a"), oldSnap, oldHeartbeat);

    // dev-a reconnects and heartbeat fires: it must sync snap 2 first, never bump heartbeat on snap 1.
    fleet.device("dev-a").state = "connected";
    state.now += 30_000;
    const sentBefore = chunkBytes(fleet.device("dev-a"));
    await expect(svc.sendHubHeartbeat()).resolves.toEqual({ ok: true });

    const updated = expectSynced(fleet.device("dev-a"), state.snap, state.now);
    expect(updated.snapshot.ino).not.toBe(oldDevA.snapshot.ino);
    expect(chunkBytes(fleet.device("dev-a"))).toBeGreaterThan(sentBefore);
    expectSafeTransfers(fleet.device("dev-a"), updated);
  });

  it("syncs pending conversation update on heartbeat before debounce elapses, and fails closed when export fails", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
    let snap = makeSnap(10);
    let now = 1_766_600_000_000;
    let failExport = false;
    const svc = createWorkGroupQuoteSync({
      client: fleet.client,
      dispatch: fleet.dispatch,
      exportSnapshot: () =>
        failExport
          ? Promise.reject(new Error("export unavailable"))
          : Promise.resolve({ snapshotSha256: snap.sha, data: Buffer.from(snap.data) }),
      listActiveMemberMachines: () => Promise.resolve(["dev-a"]),
      now: () => now,
      debounceMs: 60_000,
    });
    await expect(svc.ensureMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });
    const syncedHeartbeat = now;

    // Export failure must not refresh heartbeat.
    failExport = true;
    now += 15_000;
    const failed = await svc.sendHubHeartbeat();
    expect(failed.ok).toBe(false);
    expectSynced(fleet.device("dev-a"), snap, syncedHeartbeat);

    // New conversation before debounce fires must sync new snapshot before updating heartbeat.
    failExport = false;
    snap = makeSnap(11);
    now += 15_000;
    svc.notifyOwnerConversationUpdated();
    await expect(svc.sendHubHeartbeat()).resolves.toEqual({ ok: true });
    expectSynced(fleet.device("dev-a"), snap, now);
    svc.dispose();
  });
});

describe("R2 fix 2: debounce maxWaitMs prevents starvation", () => {
  it("forces an export and push at maxWaitMs during 20 rapid continuous notifications", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
    const { svc, state } = makeHarness({ fleet, snap: makeSnap(20), active: ["dev-a"], debounceMs: 500, maxWaitMs: 1_000 });
    for (let round = 1; round <= 2; round += 1) {
      for (let i = 0; i < 10; i += 1) {
        svc.notifyOwnerConversationUpdated();
        await vi.advanceTimersByTimeAsync(i === 9 ? 99 : 100);
      }
      await flushMicrotasks();
      expect(state.exports).toBe(round - 1);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(state.exports).toBe(round);
      expectSynced(fleet.device("dev-a"), state.snap, state.now);
    }
    svc.dispose();
  });

  it("still coalesces a short burst of 3 notifications into one export before maxWaitMs", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
    const { svc, state } = makeHarness({ fleet, snap: makeSnap(21), active: ["dev-a"], debounceMs: 500, maxWaitMs: 1_500 });
    for (let i = 0; i < 3; i += 1) {
      svc.notifyOwnerConversationUpdated();
      await vi.advanceTimersByTimeAsync(i < 2 ? 100 : 499);
    }
    await flushMicrotasks();
    expect(state.exports).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(state.exports).toBe(1);
    expectSynced(fleet.device("dev-a"), state.snap, state.now);
    svc.dispose();
  });
});

describe("R2 fix 3: removeMachineQuoteSnapshot unified { ok, reason } result", () => {
  it("returns { ok: true } when connected removal succeeds and { ok: false, reason } when offline, unlisted, invalid, or rm fails", async () => {
    const fleet = new FakeFleet({
      "dev-ok": { os: "Linux" },
      "dev-off": { os: "Linux", state: "unreachable" },
      "dev-rm-fail": { os: "Darwin" },
    });
    const rmFailClient: WorkGroupQuoteSyncDeps["client"] = {
      listMachines: () => fleet.client.listMachines(),
      readFile: (p) => fleet.client.readFile(p),
      execOnMachine: (params) => {
        if (params.machineName === "dev-rm-fail" && params.argv[0] === "rm") {
          return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "permission denied" }));
        }
        return fleet.client.execOnMachine(params);
      },
    };
    const svc = createWorkGroupQuoteSync({
      client: rmFailClient,
      dispatch: fleet.dispatch,
      exportSnapshot: () => Promise.resolve({ snapshotSha256: makeSnap(1).sha, data: makeSnap(1).data }),
      listActiveMemberMachines: () => Promise.resolve(["dev-ok", "dev-off", "dev-rm-fail"]),
      now: () => 1_766_700_000_000,
    });

    await expect(svc.ensureMachineQuoteSnapshot("dev-ok")).resolves.toEqual({ ok: true });
    await expect(svc.removeMachineQuoteSnapshot("dev-ok")).resolves.toEqual({ ok: true });
    expect(fleet.device("dev-ok").fs.files()).toEqual([]);

    const offline = await svc.removeMachineQuoteSnapshot("dev-off");
    expect(offline.ok).toBe(false);
    expect(offline.ok ? "" : offline.reason.length).toBeGreaterThan(0);

    const unlisted = await svc.removeMachineQuoteSnapshot("dev-ghost");
    expect(unlisted.ok).toBe(false);
    expect(unlisted.ok ? "" : unlisted.reason.length).toBeGreaterThan(0);

    const rmFailed = await svc.removeMachineQuoteSnapshot("dev-rm-fail");
    expect(rmFailed.ok).toBe(false);
    expect(rmFailed.ok ? "" : rmFailed.reason).toContain("permission denied");

    const hub = await svc.removeMachineQuoteSnapshot("m1");
    expect(hub.ok).toBe(false);
    const invalid = await svc.removeMachineQuoteSnapshot("");
    expect(invalid.ok).toBe(false);
  });
});

describe("R2 fix 4: in-flight ensureMachineQuoteSnapshot cannot clear removal suppression", () => {
  it("keeps device suppressed when remove runs while ensure is suspended mid-transfer", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" }, "dev-b": { os: "Darwin" } });
    const gate = deferred<boolean>();
    let gated = true;
    const gatedDispatch: WorkGroupQuoteSyncDeps["dispatch"] = {
      writeFile: async (params) => {
        if (gated && params.on === "dev-a") {
          gated = false;
          await gate.promise;
        }
        return fleet.dispatch.writeFile(params);
      },
    };
    const snap = makeSnap(50);
    const svc = createWorkGroupQuoteSync({
      client: fleet.client,
      dispatch: gatedDispatch,
      exportSnapshot: () => Promise.resolve({ snapshotSha256: snap.sha, data: Buffer.from(snap.data) }),
      listActiveMemberMachines: () => Promise.resolve(["dev-a", "dev-b"]),
      now: () => 1_766_800_000_000,
      debounceMs: 200,
    });

    const inFlightEnsure = svc.ensureMachineQuoteSnapshot("dev-a");
    await vi.waitFor(() => {
      expect(gated).toBe(false);
    });
    const removal = svc.removeMachineQuoteSnapshot("dev-a");
    gate.resolve(true);
    expect((await inFlightEnsure).ok).toBe(false);
    await expect(removal).resolves.toEqual({ ok: true });
    expect(fleet.device("dev-a").fs.files()).toEqual([]);

    const attemptsAfterRemove = fleet.device("dev-a").attempts;
    svc.notifyOwnerConversationUpdated();
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expectSynced(fleet.device("dev-b"), snap, 1_766_800_000_000));
    expect(fleet.device("dev-a").attempts).toBe(attemptsAfterRemove);
    expect(fleet.device("dev-a").fs.files()).toEqual([]);
  });

  it("aborts ensure suspended during exportSnapshot when remove happens before queue entry", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
    const exportGate = deferred<ExportedQuoteSnapshot>();
    const snap = makeSnap(51);
    const svc = createWorkGroupQuoteSync({
      client: fleet.client,
      dispatch: fleet.dispatch,
      exportSnapshot: () => exportGate.promise,
      listActiveMemberMachines: () => Promise.resolve(["dev-a"]),
      now: () => 1_766_800_000_000,
      debounceMs: 200,
    });
    const inFlightEnsure = svc.ensureMachineQuoteSnapshot("dev-a");
    await Promise.resolve();
    await expect(svc.removeMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });
    exportGate.resolve({ snapshotSha256: snap.sha, data: Buffer.from(snap.data) });
    expect((await inFlightEnsure).ok).toBe(false);
    expect(fleet.device("dev-a").fs.files()).toEqual([]);
  });
});

describe("R2 hardening: #flushChain survives unexpected throws", () => {
  it("recovers cleanly after a synchronous throw inside a debounced flush without stalling later pushes", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
    const snap = makeSnap(60);
    let throwNow = true;
    const svc = createWorkGroupQuoteSync({
      client: fleet.client,
      dispatch: fleet.dispatch,
      exportSnapshot: () => Promise.resolve({ snapshotSha256: snap.sha, data: Buffer.from(snap.data) }),
      listActiveMemberMachines: () => Promise.resolve(["dev-a"]),
      now: () => {
        if (throwNow) {
          throwNow = false;
          throw new Error("boom in clock");
        }
        return 1_766_900_000_000;
      },
      debounceMs: 200,
    });

    svc.notifyOwnerConversationUpdated();
    await vi.advanceTimersByTimeAsync(300);
    expect(fleet.device("dev-a").fs.files()).toEqual([]);

    svc.notifyOwnerConversationUpdated();
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expectSynced(fleet.device("dev-a"), snap, 1_766_900_000_000));
    svc.dispose();
  });
});
