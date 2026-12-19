import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, HerdrMachineView, RemoteExecParams } from "../adapters/herdr-types.ts";
import { FakeFleet } from "../testing/work-groups-874-fleet-test-fixture.ts";
import { CHUNK_LIMIT, chunkBytes, expectSafeTransfers, expectSynced, makeSnap } from "../testing/work-groups-874-test-fixture.ts";
import {
  createWorkGroupQuoteSync,
  type EnsureQuoteSnapshotResult,
  type ExportedQuoteSnapshot,
  type WorkGroupQuoteSync,
  type WorkGroupQuoteSyncDeps,
} from "./work-group-quote-sync.ts";

function buildFleetService(options: {
  readonly fleet: FakeFleet;
  readonly snap?: ReturnType<typeof makeSnap>;
  readonly active?: readonly string[];
  readonly omitReadFile?: boolean;
  readonly debounceMs?: number;
}): {
  readonly svc: WorkGroupQuoteSync;
  readonly state: { snap: ReturnType<typeof makeSnap>; now: number; exports: number };
} {
  const state = {
    snap: options.snap ?? makeSnap(42),
    now: 1_766_100_000_000,
    exports: 0,
  };
  const client: WorkGroupQuoteSyncDeps["client"] =
    options.omitReadFile === true
      ? {
          listMachines: () => options.fleet.client.listMachines(),
          execOnMachine: (params) => options.fleet.client.execOnMachine(params),
        }
      : options.fleet.client;
  const deps: WorkGroupQuoteSyncDeps = {
    client,
    dispatch: options.fleet.dispatch,
    exportSnapshot: (): Promise<ExportedQuoteSnapshot> => {
      state.exports += 1;
      return Promise.resolve({
        snapshotSha256: state.snap.sha,
        data: Buffer.from(state.snap.data),
      });
    },
    listActiveMemberMachines: () => Promise.resolve(options.active ?? []),
    now: () => state.now,
    ...(options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}),
  };
  return { svc: createWorkGroupQuoteSync(deps), state };
}

function makeStubProbeService(
  onExec: (params: RemoteExecParams) => Promise<HerdrExecResult>,
): { readonly svc: WorkGroupQuoteSync; readonly writes: string[] } {
  const writes: string[] = [];
  const machineView: HerdrMachineView = {
    name: "dev-probe",
    target: "dev-probe",
    id: "id-dev-probe",
    host: "dev-probe.lan",
    version: "0.1.23",
    state: "connected",
  };
  const snap = makeSnap(9);
  const svc = createWorkGroupQuoteSync({
    client: {
      listMachines: () => Promise.resolve([machineView]),
      execOnMachine: onExec,
    },
    dispatch: {
      writeFile: (params) => {
        writes.push(params.path);
        return Promise.resolve({
          path: params.path,
          bytes: Buffer.from(params.dataBase64, "base64").length,
        });
      },
    },
    exportSnapshot: () => Promise.resolve({ snapshotSha256: snap.sha, data: snap.data }),
    listActiveMemberMachines: () => Promise.resolve(["dev-probe"]),
    now: () => 1_766_100_000_000,
  });
  return { svc, writes };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("work-group-quote-sync target and environment validation", () => {
  it.each(["m1", "", "   ", "bad\0name", "unknown-host"])(
    "refuses invalid, hub, or unlisted machine target %j without remote side effects",
    async (target) => {
      const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
      const { svc, state } = buildFleetService({ fleet });
      const res: EnsureQuoteSnapshotResult = await svc.ensureMachineQuoteSnapshot(target);
      expect(res.ok).toBe(false);
      expect(state.exports).toBe(0);
      expect(fleet.device("dev-a").attempts).toBe(0);
      expect(fleet.violations).toEqual([]);
    },
  );

  it.each([
    ["empty HOME", "", "Linux"],
    ["relative HOME", "relative/home", "Linux"],
    ["tilde HOME", "~/orca", "Darwin"],
    ["root HOME", "/", "Linux"],
    ["unsupported OS", "/home/orca-dev", "FreeBSD"],
  ])("fails closed on %s before writing any bytes", async (label, homeOut, osOut) => {
    const { svc, writes } = makeStubProbeService((params) => {
      if (params.argv[0] === "printenv") return Promise.resolve(fakeHcExecResult({ stdout: `${homeOut}\n` }));
      if (params.argv[0] === "uname") return Promise.resolve(fakeHcExecResult({ stdout: `${osOut}\n` }));
      return Promise.resolve(fakeHcExecResult({ code: 0 }));
    });
    const res = await svc.ensureMachineQuoteSnapshot("dev-probe");
    expect(res.ok, label).toBe(false);
    expect(writes).toEqual([]);
  });
});

describe("work-group-quote-sync command fallbacks and mode repair", () => {
  it("supports cat fallback when client.readFile is omitted and falls back when primary sha tool returns 127", async () => {
    const fleet = new FakeFleet({ "dev-mac": { os: "Darwin" } });
    const dev = fleet.device("dev-mac");
    let shasumMissing = true;
    const clientNoRead: WorkGroupQuoteSyncDeps["client"] = {
      listMachines: () => fleet.client.listMachines(),
      execOnMachine: (params) => {
        if (shasumMissing && params.argv[0] === "shasum") {
          return Promise.resolve(fakeHcExecResult({ code: 127, stderr: "shasum: not found" }));
        }
        return fleet.client.execOnMachine(params);
      },
    };
    const snap = makeSnap(15);
    let nowMs = 1_766_200_000_000;
    const svc = createWorkGroupQuoteSync({
      client: clientNoRead,
      dispatch: fleet.dispatch,
      exportSnapshot: () => Promise.resolve({ snapshotSha256: snap.sha, data: Buffer.from(snap.data) }),
      listActiveMemberMachines: () => Promise.resolve(["dev-mac"]),
      now: () => nowMs,
    });

    await expect(svc.ensureMachineQuoteSnapshot("dev-mac")).resolves.toEqual({ ok: true });
    const first = expectSynced(dev, snap, nowMs);
    const sent = chunkBytes(dev);

    shasumMissing = false;
    nowMs += 20_000;
    await expect(svc.ensureMachineQuoteSnapshot("dev-mac")).resolves.toEqual({ ok: true });
    const second = expectSynced(dev, snap, nowMs);
    expect(second.snapshot.ino).toBe(first.snapshot.ino);
    expect(chunkBytes(dev)).toBe(sent);

    nowMs += 15_000;
    await svc.sendHubHeartbeat();
    expectSynced(dev, snap, nowMs);
  });

  it("repairs tampered 0644 snapshot mode on ensure and refuses heartbeat refresh on corrupted snapshot", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
    const dev = fleet.device("dev-a");
    const { svc, state } = buildFleetService({ fleet, active: ["dev-a"] });

    await expect(svc.ensureMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });
    const initial = expectSynced(dev, state.snap, state.now);
    const initialHeartbeat = state.now;

    dev.fs.chmod(initial.snapshot.path, 0o644);
    state.now += 10_000;
    await svc.sendHubHeartbeat();
    expect(dev.fs.get(initial.meta.path)?.data.toString("utf8")).toContain(String(initialHeartbeat));

    await expect(svc.ensureMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });
    const repaired = expectSynced(dev, state.snap, state.now);
    expect(repaired.snapshot.mode & 0o7777).toBe(0o600);
    expect(repaired.snapshot.ino).not.toBe(initial.snapshot.ino);
  });
});

describe("work-group-quote-sync export failure, lifecycle close, and removal suppression", () => {
  it("fails closed when exportSnapshot throws or returns invalid digest, and cancels pending timer on close/dispose", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
    let failExport = true;
    const svcBadExport = createWorkGroupQuoteSync({
      client: fleet.client,
      dispatch: fleet.dispatch,
      exportSnapshot: () =>
        failExport
          ? Promise.reject(new Error("sqlite busy"))
          : Promise.resolve({ snapshotSha256: "not-a-sha256", data: Buffer.from("abc") }),
      listActiveMemberMachines: () => Promise.resolve(["dev-a"]),
      now: () => 1_766_300_000_000,
    });

    await expect(svcBadExport.ensureMachineQuoteSnapshot("dev-a")).resolves.toMatchObject({ ok: false });
    failExport = false;
    await expect(svcBadExport.ensureMachineQuoteSnapshot("dev-a")).resolves.toMatchObject({ ok: false });
    expect(fleet.device("dev-a").fs.files()).toEqual([]);

    const { svc, state } = buildFleetService({ fleet, active: ["dev-a"], debounceMs: 1_000 });
    svc.notifyOwnerConversationUpdated();
    svc.dispose();
    svc.notifyOwnerConversationUpdated();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.exports).toBe(0);
    svc.close();
  });

  it("suppresses pending debounced push after removeMachineQuoteSnapshot even while machine remains listed", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" }, "dev-b": { os: "Darwin" } });
    const { svc, state } = buildFleetService({
      fleet,
      active: ["dev-a", "dev-b"],
      debounceMs: 1_000,
    });
    await expect(svc.ensureMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });
    await expect(svc.ensureMachineQuoteSnapshot("dev-b")).resolves.toEqual({ ok: true });

    state.snap = makeSnap(88);
    svc.notifyOwnerConversationUpdated();
    await vi.advanceTimersByTimeAsync(200);
    await svc.removeMachineQuoteSnapshot("dev-a");
    const attemptsAfterRemove = fleet.device("dev-a").attempts;

    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => {
      expectSynced(fleet.device("dev-b"), state.snap, state.now);
    });
    expect(fleet.device("dev-a").fs.files()).toEqual([]);
    expect(fleet.device("dev-a").attempts).toBe(attemptsAfterRemove);
    await svc.removeMachineQuoteSnapshot("m1");
    expect(fleet.violations).toEqual([]);
  });
});

describe("work-group-quote-sync chunk size boundary (8 MiB)", () => {
  it("writes exactly 8 MiB as a single temporary file without splitting into parts", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Linux" } });
    const dev = fleet.device("dev-a");
    const { svc, state } = buildFleetService({ fleet, snap: makeSnap(30, CHUNK_LIMIT) });

    await expect(svc.ensureMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });

    const chunks = dev.writes.filter((w) => w.chunk);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.size).toBe(CHUNK_LIMIT);
    expect(chunks[0]?.path).not.toContain(".part-");
    expectSafeTransfers(dev, expectSynced(dev, state.snap, state.now));
  });

  it("splits 8 MiB + 1 byte into exactly 2 chunks (8 MiB and 1 byte)", async () => {
    const fleet = new FakeFleet({ "dev-a": { os: "Darwin" } });
    const dev = fleet.device("dev-a");
    const { svc, state } = buildFleetService({ fleet, snap: makeSnap(31, CHUNK_LIMIT + 1) });

    await expect(svc.ensureMachineQuoteSnapshot("dev-a")).resolves.toEqual({ ok: true });

    const chunks = dev.writes.filter((w) => w.chunk);
    expect(chunks.map((w) => w.size)).toEqual([CHUNK_LIMIT, 1]);
    expect(chunks.every((w) => w.path.includes(".part-"))).toBe(true);
    expectSafeTransfers(dev, expectSynced(dev, state.snap, state.now));
  });
});
