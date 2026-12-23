// 撤设备：远端快照、元数据、私有目录一起删干净；撤掉之后，防抖中的推送和进行中的同步都不能把它写回去。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { FakeFleet } from "../testing/work-group-quote-fleet-test-fixture.ts";
import {
  chunkBytes, ensureOk, expectSynced, makeQuoteSync, makeSnap, REFUSED,
} from "./work-group-quote-sync-test-fixture.ts";
import type { ExportedQuoteSnapshot } from "./work-group-quote-sync.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("快照、元数据和私有目录都删干净；之后再派活会重新完整同步", async () => {
  const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
  const h = makeQuoteSync(fleet, { active: ["dev-a"] });
  const dev = fleet.device("dev-a");
  await ensureOk(h, "dev-a");
  const layout = expectSynced(dev, h.snap, h.clock.now);

  await expect(h.svc.removeMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });
  expect(dev.fs.files().map((f) => f.path), "snapshot and metadata deleted").toEqual([]);
  expect(dev.fs.isDir(layout.dir), "private dir deleted").toBe(false);

  const sent = chunkBytes(dev);
  await ensureOk(h, "dev-a");
  expectSynced(dev, h.snap, h.clock.now);
  expect(chunkBytes(dev), "no stale 'already synced' memory").toBeGreaterThan(sent);
});

it("设备断线、没登记、名字无效、是主控机，或 rm 失败：如实报失败和原因", async () => {
  const fleet = new FakeFleet({ "dev-off": { state: "unreachable" }, "dev-rm-fail": { os: "Darwin" } });
  const { svc } = makeQuoteSync(fleet, {
    deps: {
      client: {
        listMachines: () => fleet.client.listMachines(),
        execOnMachine: (params) => params.argv[0] === "rm"
          ? Promise.resolve(fakeHcExecResult({ code: 1, stderr: "permission denied" }))
          : fleet.client.execOnMachine(params),
      },
    },
  });
  for (const machine of ["dev-off", "dev-ghost", "", "m1"]) {
    expect(await svc.removeMachineQuoteSnapshot(machine), JSON.stringify(machine)).toEqual(REFUSED);
  }
  const reason: unknown = expect.stringMatching(/^rm -rf failed .*\(exit code 1\)$/u);
  expect(await svc.removeMachineQuoteSnapshot("dev-rm-fail")).toEqual({ ok: false, reason });
  expect(fleet.violations).toEqual([]);
});

it("设备还在列表里也不再收到防抖中的推送，别的设备照常收到", async () => {
  const fleet = new FakeFleet({ "dev-a": { os: "Linux" }, "dev-b": { os: "Darwin" } });
  const h = makeQuoteSync(fleet, { active: ["dev-a", "dev-b"], deps: { debounceMs: 1_000 } });
  const devA = fleet.device("dev-a");
  await ensureOk(h, "dev-a", "dev-b");
  h.snap = makeSnap(88);
  h.svc.notifyOwnerConversationUpdated();
  await vi.advanceTimersByTimeAsync(200);

  await h.svc.removeMachineQuoteSnapshot("dev-a");
  const attempts = devA.attempts;
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expectSynced(fleet.device("dev-b"), h.snap, h.clock.now));
  expect(devA.fs.files()).toEqual([]);
  expect(devA.attempts, "removed device is not contacted again").toBe(attempts);
  expect(fleet.violations).toEqual([]);
});

it("同步传到一半时撤设备：那次同步算失败，远端不留文件，之后的推送也不再碰它", async () => {
  const fleet = new FakeFleet({ "dev-a": { os: "Linux" }, "dev-b": { os: "Darwin" } });
  const gate = Promise.withResolvers<undefined>();
  let gated = true;
  const h = makeQuoteSync(fleet, {
    active: ["dev-a", "dev-b"],
    deps: {
      debounceMs: 200,
      dispatch: {
        writeFile: async (params) => {
          if (gated && params.on === "dev-a") {
            gated = false;
            await gate.promise;
          }
          return fleet.dispatch.writeFile(params);
        },
      },
    },
  });
  const devA = fleet.device("dev-a");
  const inFlight = h.svc.ensureMachineQuoteSnapshot("dev-a");
  await vi.waitFor(() => { expect(gated).toBe(false); });
  const removal = h.svc.removeMachineQuoteSnapshot("dev-a");
  gate.resolve(undefined);
  expect(await inFlight).toEqual(REFUSED);
  await expect(removal).resolves.toEqual({ ok: true });
  expect(devA.fs.files()).toEqual([]);

  const attempts = devA.attempts;
  h.svc.notifyOwnerConversationUpdated();
  await vi.advanceTimersByTimeAsync(500);
  await vi.waitFor(() => expectSynced(fleet.device("dev-b"), h.snap, h.clock.now));
  expect(devA.attempts).toBe(attempts);
  expect(devA.fs.files()).toEqual([]);
});

it("同步还在等本机导出时撤设备：那次同步算失败，远端不留文件", async () => {
  const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
  const gate = Promise.withResolvers<ExportedQuoteSnapshot>();
  const h = makeQuoteSync(fleet, { active: ["dev-a"], deps: { exportSnapshot: () => gate.promise } });
  const inFlight = h.svc.ensureMachineQuoteSnapshot("dev-a");
  await Promise.resolve();
  await expect(h.svc.removeMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });
  gate.resolve({ snapshotSha256: h.snap.sha, data: Buffer.from(h.snap.data) });
  expect(await inFlight).toEqual(REFUSED);
  expect(fleet.device("dev-a").fs.files()).toEqual([]);
});
