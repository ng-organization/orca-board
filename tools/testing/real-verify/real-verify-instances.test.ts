import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HC_SESSION_ENV,
  HC_SOCKET_ENV,
  HC_TERMINAL_SOCKET_ENV,
  XDG_RUNTIME_DIR_ENV,
  XDG_STATE_HOME_ENV,
  deriveRealVerifyHcSession,
} from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import {
  buildStopEnvForRecord,
  formatIdleDuration,
  formatListedInstanceLine,
  isVerifyEntryAlive,
  instanceRecordPath,
  listVerifyInstances,
  readInstanceRecord,
  removeInstanceRecord,
  sweepStaleInstances,
  writeInstanceRecord,
  type InstanceRecord,
} from "./real-verify-instances.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function sampleRecord(instanceDir: string, overrides?: Partial<InstanceRecord>): InstanceRecord {
  const instanceName = overrides?.instanceName ?? "alpha";
  return {
    instanceName,
    hcSession: deriveRealVerifyHcSession(instanceDir),
    pid: 1001,
    cliPid: 1002,
    cwd: "/virtual/worktree",
    ownedRuntimeDir: "/tmp/ov-501-deadbeef",
    xdgStateHome: join(instanceDir, "hc-state"),
    xdgRuntimeDir: "/tmp/ov-501-deadbeef",
    startedAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  };
}

it("writes, reads, and removes instance records atomically and ignores corrupt files", async () => {
  const dir = await makeTempDir("orca-rv-rec-");
  expect(await readInstanceRecord(dir)).toBeNull();
  const rec = sampleRecord(dir);
  await writeInstanceRecord(dir, rec);
  expect(await readInstanceRecord(dir)).toEqual(rec);
  await writeFile(instanceRecordPath(dir), "{not-json", "utf8");
  expect(await readInstanceRecord(dir)).toBeNull();
  await removeInstanceRecord(dir);
  expect(existsSync(instanceRecordPath(dir))).toBe(false);
});

it("formats idle durations with units and strips redirecting socket vars from stop env", () => {
  expect(formatIdleDuration(-500)).toBe("0s");
  expect(formatIdleDuration(12_400)).toBe("12s");
  expect(formatIdleDuration(125_000)).toBe("2m");
  expect(formatIdleDuration(7_200_000)).toBe("2h");
  expect(formatIdleDuration(172_800_000)).toBe("2d");

  const line = formatListedInstanceLine({
    instanceName: "bravo",
    hcSession: "orca-verify-abcdef01",
    alive: true,
    idleMs: 5_000,
    hasRecord: true,
  });
  expect(line).toBe("bravo\tsession=orca-verify-abcdef01\tstatus=alive\tidle=5s");

  const instanceDir = "/virtual/cache/orca-board-verify/alpha";
  const rec = sampleRecord(instanceDir);
  const stopEnv = buildStopEnvForRecord(instanceDir, rec, {
    PATH: "/usr/bin",
    [HC_SOCKET_ENV]: "/tmp/default.sock",
    [HC_TERMINAL_SOCKET_ENV]: "/tmp/default.sock",
    [HC_SESSION_ENV]: "default",
  });
  expect(stopEnv[HC_SOCKET_ENV]).toBeUndefined();
  expect(stopEnv[HC_TERMINAL_SOCKET_ENV]).toBeUndefined();
  expect(stopEnv[HC_SESSION_ENV]).toBe(rec.hcSession);
  expect(stopEnv[XDG_STATE_HOME_ENV]).toBe(rec.xdgStateHome);
  expect(stopEnv[XDG_RUNTIME_DIR_ENV]).toBe(rec.xdgRuntimeDir);
});

async function plantSweepFixture(verifyRoot: string, outside: string) {
  const dirs = {
    deadDir: join(verifyRoot, "dead-pid"), cwdGoneDir: join(verifyRoot, "cwd-gone"),
    liveDir: join(verifyRoot, "live-sib"), excludedDir: join(verifyRoot, "self"),
    plantedDir: join(verifyRoot, "keep-me"),
  };
  await mkdir(dirs.plantedDir, { recursive: true });
  await writeFile(join(dirs.plantedDir, "keep.txt"), "keep", "utf8");
  await symlink(outside, join(verifyRoot, "linked"), "dir");
  await writeFile(join(outside, "keep.txt"), "outside", "utf8");
  const recs = {
    deadRec: sampleRecord(dirs.deadDir, { instanceName: "dead-pid", pid: 2001, cliPid: 2002, cwd: "/wt/dead", ownedRuntimeDir: "/tmp/ov-1-dead" }),
    cwdGoneRec: sampleRecord(dirs.cwdGoneDir, { instanceName: "cwd-gone", pid: 3001, cliPid: 3002, cwd: "/wt/deleted", ownedRuntimeDir: "/tmp/ov-1-cwd" }),
    liveRec: sampleRecord(dirs.liveDir, { instanceName: "live-sib", pid: 4001, cliPid: 4002, cwd: "/wt/live", ownedRuntimeDir: "/tmp/ov-1-live" }),
    selfRec: sampleRecord(dirs.excludedDir, { instanceName: "self", pid: 5001, cliPid: 5002, cwd: "/wt/deleted", ownedRuntimeDir: "/tmp/ov-1-self" }),
  };
  await writeInstanceRecord(dirs.deadDir, recs.deadRec);
  await writeInstanceRecord(dirs.cwdGoneDir, recs.cwdGoneRec);
  await writeInstanceRecord(dirs.liveDir, recs.liveRec);
  await writeInstanceRecord(dirs.excludedDir, recs.selfRec);
  return { ...dirs, ...recs };
}

it("sweeps instances with dead pid or missing cwd, stops session before deleting, and skips live, excluded, unrecorded, and symlink dirs", async () => {
  const verifyRoot = await makeTempDir("orca-rv-sweep-");
  const outside = await makeTempDir("orca-rv-outside-");
  const events: string[] = [];
  const f = await plantSweepFixture(verifyRoot, outside);
  const livePids = new Set<number>([3001, 3002, 4001, 4002, 2002]);
  const res = await sweepStaleInstances(verifyRoot, {
    excludeInstanceName: "self", env: {},
    deps: {
      checkPidAlive: (pid) => livePids.has(pid),
      pathExists: (target) => target === "/wt/dead" || target === "/wt/live",
      signalPid: (pid, signal) => { events.push(`signal:${String(pid)}:${signal}`); livePids.delete(pid); return true; },
      stopSession: ({ hcSession }) => { events.push(`stop:${hcSession}`); return Promise.resolve({ kind: "stopped" }); },
      cleanRuntimeDir: (rt) => { events.push(`cleanRt:${rt}`); return Promise.resolve({ ok: true }); },
      waitMs: () => Promise.resolve(),
    },
  });
  expect(res).toEqual({ removedInstances: ["cwd-gone", "dead-pid"], skippedInstances: ["keep-me", "linked", "live-sib", "self"], failedInstances: [] });
  expect([existsSync(f.deadDir), existsSync(f.cwdGoneDir), existsSync(f.liveDir), existsSync(f.excludedDir)]).toEqual([false, false, true, true]);
  expect([existsSync(join(f.plantedDir, "keep.txt")), existsSync(join(outside, "keep.txt"))]).toEqual([true, true]);
  expect(events.indexOf(`stop:${f.deadRec.hcSession}`)).toBeLessThan(events.indexOf(`cleanRt:/tmp/ov-1-dead`));
  expect(events).toEqual(expect.arrayContaining([`signal:2002:SIGTERM`, `stop:${f.deadRec.hcSession}`, `signal:3001:SIGTERM`, `stop:${f.cwdGoneRec.hcSession}`, `cleanRt:/tmp/ov-1-cwd`]));
  expect(events).not.toContain(`stop:${f.liveRec.hcSession}`);
  expect(events).not.toContain(`stop:${f.selfRec.hcSession}`);
});

it("keeps stale instance directory when stopping its herdr-core session fails", async () => {
  const verifyRoot = await makeTempDir("orca-rv-fail-");
  const deadDir = join(verifyRoot, "dead");
  await writeInstanceRecord(deadDir, sampleRecord(deadDir, { instanceName: "dead", pid: 9001, cliPid: null, cwd: "/wt/gone" }));

  const errs: string[] = [];
  const res = await sweepStaleInstances(verifyRoot, {
    env: {},
    deps: {
      checkPidAlive: () => false,
      pathExists: () => false,
      stopSession: () => Promise.resolve({ kind: "failed", exitCode: 3, reason: "boom" }),
      writeStderr: (line) => { errs.push(line); },
    },
  });
  expect(res).toEqual({ removedInstances: [], skippedInstances: [], failedInstances: ["dead"] });
  expect(existsSync(deadDir)).toBe(true);
  expect(errs.join("")).toContain("dead");
});

it("lists live, dead, and unrecorded instances read-only without deleting anything", async () => {
  const verifyRoot = await makeTempDir("orca-rv-list-");
  const liveDir = join(verifyRoot, "bravo");
  const deadDir = join(verifyRoot, "alpha");
  const legacyDir = join(verifyRoot, "legacy");
  await mkdir(legacyDir, { recursive: true });
  await writeInstanceRecord(liveDir, sampleRecord(liveDir, { instanceName: "bravo", pid: 6001, updatedAt: "2026-12-21T00:00:00.000Z" }));
  await writeInstanceRecord(deadDir, sampleRecord(deadDir, { instanceName: "alpha", pid: 6002, updatedAt: "2026-12-21T00:00:00.000Z" }));

  const listed = await listVerifyInstances(verifyRoot, {
    nowMs: () => Date.parse("2026-12-21T00:01:30.000Z"),
    checkPidAlive: (pid) => pid === 6001,
  });
  expect(listed.map((e) => ({ name: e.instanceName, alive: e.alive, hasRecord: e.hasRecord }))).toEqual([
    { name: "alpha", alive: false, hasRecord: true },
    { name: "bravo", alive: true, hasRecord: true },
    { name: "legacy", alive: false, hasRecord: false },
  ]);
  expect(existsSync(deadDir)).toBe(true);
  expect(existsSync(liveDir)).toBe(true);
  expect(existsSync(legacyDir)).toBe(true);
});

it("treats reused pids with mismatched commands as stale and never signals unrelated processes", async () => {
  const verifyRoot = await makeTempDir("orca-rv-reuse-");
  const reusedDir = join(verifyRoot, "reused");
  const rec = sampleRecord(reusedDir, {
    instanceName: "reused",
    pid: 7001,
    cliPid: 7002,
    cwd: "/wt/still-here",
    ownedRuntimeDir: "/tmp/ov-1-reused",
  });
  await writeInstanceRecord(reusedDir, rec);

  const listed = await listVerifyInstances(verifyRoot, {
    checkPidAlive: () => true,
    checkProcessMatches: () => false,
  });
  expect(listed).toEqual([
    expect.objectContaining({ instanceName: "reused", alive: false, hasRecord: true }),
  ]);

  const signaled: string[] = [];
  const stopped: string[] = [];
  const cleaned: string[] = [];
  const res = await sweepStaleInstances(verifyRoot, {
    env: {},
    deps: {
      checkPidAlive: () => true,
      checkProcessMatches: () => false,
      pathExists: () => true,
      signalPid: (pid, signal) => { signaled.push(`${String(pid)}:${signal}`); return true; },
      stopSession: ({ hcSession }) => { stopped.push(hcSession); return Promise.resolve({ kind: "stopped" }); },
      cleanRuntimeDir: (rt) => { cleaned.push(rt); return Promise.resolve({ ok: true }); },
      waitMs: () => Promise.resolve(),
    },
  });
  expect(res).toEqual({ removedInstances: ["reused"], skippedInstances: [], failedInstances: [] });
  expect(signaled).toEqual([]);
  expect(stopped).toEqual([rec.hcSession]);
  expect(cleaned).toEqual(["/tmp/ov-1-reused"]);
  expect(existsSync(reusedDir)).toBe(false);
});

it("does not treat the current vitest worker as a verify entry", () => {
  expect(isVerifyEntryAlive(process.pid)).toBe(false);
});

it("signals only the real cli when just the entry pid was reused", async () => {
  const verifyRoot = await makeTempDir("orca-rv-partial-");
  const dir = join(verifyRoot, "partial");
  await writeInstanceRecord(dir, sampleRecord(dir, { instanceName: "partial", pid: 8001, cliPid: 8002, cwd: "/wt/gone" }));
  const live = new Set([8001, 8002]);
  const signaled: string[] = [];
  await sweepStaleInstances(verifyRoot, {
    env: {},
    deps: {
      checkPidAlive: (pid) => live.has(pid),
      checkProcessMatches: (pid, role) => pid > 0 && role === "cli",
      pathExists: () => false,
      signalPid: (pid, signal) => { signaled.push(`${String(pid)}:${signal}`); live.delete(pid); return true; },
      stopSession: () => Promise.resolve({ kind: "stopped" }),
      cleanRuntimeDir: () => Promise.resolve({ ok: true }),
      waitMs: () => Promise.resolve(),
    },
  });
  expect(signaled).toEqual(["8002:SIGTERM"]);
});

it("never escalates to SIGKILL on a pid reused after SIGTERM", async () => {
  const verifyRoot = await makeTempDir("orca-rv-kill-reuse-");
  const dir = join(verifyRoot, "kr");
  await writeInstanceRecord(dir, sampleRecord(dir, { instanceName: "kr", pid: 8101, cliPid: null, cwd: "/wt/gone" }));
  const signaled: string[] = [];
  let termSent = false;
  await sweepStaleInstances(verifyRoot, {
    env: {},
    deps: {
      checkPidAlive: () => true,
      checkProcessMatches: () => !termSent,
      pathExists: () => false,
      signalPid: (pid, signal) => { signaled.push(`${String(pid)}:${signal}`); termSent = true; return true; },
      stopSession: () => Promise.resolve({ kind: "stopped" }),
      cleanRuntimeDir: () => Promise.resolve({ ok: true }),
      waitMs: () => Promise.resolve(),
    },
  });
  expect(signaled).toEqual(["8101:SIGTERM"]);
});

it("#1776 2 stale sweep leaves the cli of an instance alone when its entry identity is unknown", async () => {
  const verifyRoot = await makeTempDir("orca-rv-unknown-");
  const dir = join(verifyRoot, "unknown");
  await writeInstanceRecord(dir, sampleRecord(dir, { instanceName: "unknown", pid: 8201, cliPid: 8202 }));
  const signaled: string[] = [];
  const live = new Set([8201, 8202]);
  const res = await sweepStaleInstances(verifyRoot, {
    env: {},
    deps: {
      checkPidAlive: (pid) => live.has(pid),
      inspectProcess: (pid) => (pid === 8201 ? "unknown" : "match"),
      pathExists: () => true,
      signalPid: (pid, signal) => { signaled.push(`${String(pid)}:${signal}`); live.delete(pid); return true; },
      stopSession: () => Promise.resolve({ kind: "stopped" }),
      cleanRuntimeDir: () => Promise.resolve({ ok: true }),
      waitMs: () => Promise.resolve(),
      writeStderr: () => undefined,
    },
  });
  expect(signaled).toEqual([]);
  expect(res.removedInstances).toEqual([]);
  expect(existsSync(dir)).toBe(true);
});
