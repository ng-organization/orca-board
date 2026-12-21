import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forceRemoveDir } from "./temp-cleanup-fs.ts";
import {
  RUN_META_FILE_NAME,
  createRunRootDir,
  createShortSocketDir,
  formatRunMeta,
  parseOwnerPidFromEntryName,
} from "./temp-cleanup-run.ts";
import { sweepStaleTestRuns } from "./temp-cleanup-sweep.ts";

const WORK_DIRS: string[] = [];

async function makeTempWork(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-temp-cleanup-sweep-unit-"));
  WORK_DIRS.push(dir);
  return dir;
}

async function setTreeMtime(target: string, when: Date): Promise<void> {
  const info = await lstat(target);
  if (info.isDirectory() && !info.isSymbolicLink()) {
    await chmod(target, info.mode | 0o700);
    for (const name of await readdir(target)) {
      await setTreeMtime(join(target, name), when);
    }
    await chmod(target, info.mode);
  }
  await utimes(target, when, when);
}

async function createFakeRun(
  sys: string,
  name: string,
  opts: {
    readonly pid: number;
    readonly uid: number;
    readonly shortDir: string | null;
    readonly when: Date;
    readonly locked?: boolean;
  },
): Promise<string> {
  const dir = join(sys, name);
  await mkdir(dir, { recursive: true });
  if (opts.shortDir !== null) {
    await mkdir(opts.shortDir, { recursive: true });
    await utimes(opts.shortDir, opts.when, opts.when);
  }
  const meta = join(dir, RUN_META_FILE_NAME);
  await writeFile(meta, formatRunMeta({ pid: opts.pid, uid: opts.uid, shortSocketDir: opts.shortDir }), "utf8");
  if (opts.locked === true) {
    const ro = join(dir, "locked");
    await mkdir(ro, { recursive: true });
    await writeFile(join(ro, "x.txt"), "x", "utf8");
    await setTreeMtime(ro, opts.when);
    await chmod(ro, 0o500);
  }
  await utimes(meta, opts.when, opts.when);
  await utimes(dir, opts.when, opts.when);
  return dir;
}

afterEach(async () => {
  for (const dir of WORK_DIRS.splice(0)) {
    if (existsSync(dir)) {
      await forceRemoveDir(dir);
    }
  }
});

describe("temp-cleanup-sweep", () => {
  it("sweeps only stale dead-process runs owned by current uid and matching short base", async () => {
    const work = await makeTempWork();
    const sys = join(work, "sys");
    const shortBase = join(work, "short");
    const foreignBase = join(work, "foreign");
    await Promise.all([mkdir(sys, { recursive: true }), mkdir(shortBase, { recursive: true }), mkdir(foreignBase, { recursive: true })]);
    const nowMs = Date.now();
    const staleDate = new Date(nowMs - 7 * 3_600_000);
    const youngDate = new Date(nowMs - 1 * 3_600_000);

    const deadOldShort = join(shortBase, "orca-s-deadold");
    const foreignShort = join(foreignBase, "orca-s-foreign");
    const deadOld = await createFakeRun(sys, "orca-test-run-dead-old", { pid: 111, uid: 500, shortDir: deadOldShort, when: staleDate, locked: true });
    const deadYoung = await createFakeRun(sys, "orca-test-run-dead-young", { pid: 222, uid: 500, shortDir: null, when: youngDate });
    const aliveOld = await createFakeRun(sys, "orca-test-run-alive-old", { pid: 333, uid: 500, shortDir: null, when: staleDate });
    const foreignShortRun = await createFakeRun(sys, "orca-test-run-foreign", { pid: 444, uid: 500, shortDir: foreignShort, when: staleDate });

    const res = await sweepStaleTestRuns(sys, shortBase, 6 * 3_600_000, {
      nowMs,
      currentUid: null,
      checkPidAlive: (pid) => pid === 333,
    });

    expect([existsSync(deadOld), existsSync(deadOldShort), existsSync(deadYoung), existsSync(aliveOld), existsSync(foreignShortRun), existsSync(foreignShort)])
      .toEqual([false, false, true, true, false, true]);
    expect(res.removedRunDirs).toHaveLength(2);
    expect(res.removedShortDirs).toEqual([deadOldShort]);
  });

  it("sweeps stale meta-less run dirs and unlinked short socket dirs by pid in name", async () => {
    const work = await makeTempWork();
    const sys = join(work, "sys");
    const shortBase = join(work, "short");
    await Promise.all([mkdir(sys, { recursive: true }), mkdir(shortBase, { recursive: true })]);
    const nowMs = Date.now();
    const staleDate = new Date(nowMs - 7 * 3_600_000);
    const deadRun = join(sys, "orca-test-run-4444-nometa");
    const deadShort = join(shortBase, "orca-s-4444-nometa");
    const aliveRun = join(sys, "orca-test-run-5555-nometa");
    const aliveShort = join(shortBase, "orca-s-5555-nometa");
    const unknownRun = join(sys, "orca-test-run-nonpid-nometa");
    const unknownShort = join(shortBase, "orca-s-nonpid-nometa");
    const youngRunShort = join(shortBase, "orca-s-6666-younglinked");
    for (const dir of [deadRun, deadShort, aliveRun, aliveShort, unknownRun, unknownShort]) {
      await mkdir(dir, { recursive: true });
      await utimes(dir, staleDate, staleDate);
    }
    await createFakeRun(sys, "orca-test-run-6666-young", { pid: 6666, uid: 500, shortDir: youngRunShort, when: new Date(nowMs - 3_600_000) });
    await utimes(youngRunShort, staleDate, staleDate);

    const res = await sweepStaleTestRuns(sys, shortBase, 6 * 3_600_000, {
      nowMs,
      currentUid: null,
      checkPidAlive: (pid) => pid === 5555,
    });

    expect([
      existsSync(deadRun), existsSync(deadShort), existsSync(aliveRun), existsSync(aliveShort),
      existsSync(unknownRun), existsSync(unknownShort), existsSync(youngRunShort),
    ]).toEqual([false, false, true, true, true, true, true]);
    expect(res.removedRunDirs).toEqual([deadRun]);
    expect(res.removedShortDirs).toEqual([deadShort]);
  });
});

describe("temp-cleanup-run owner pid prefix", () => {
  it("encodes creator pid in run root and short socket dir prefixes and parses it back", async () => {
    const work = await makeTempWork();
    const sys = join(work, "sys");
    const shortBase = join(work, "short");
    await Promise.all([mkdir(sys, { recursive: true }), mkdir(shortBase, { recursive: true })]);
    const runRoot = await createRunRootDir(sys, 4242);
    const shortDir = await createShortSocketDir(shortBase, 4242);
    expect(runRoot).toMatch(/\/orca-test-run-4242-[^/]+$/u);
    expect(shortDir).toMatch(/\/orca-s-4242-[^/]+$/u);
    expect(existsSync(join(runRoot, RUN_META_FILE_NAME))).toBe(true);
    expect(existsSync(join(shortDir, RUN_META_FILE_NAME))).toBe(true);
    expect(parseOwnerPidFromEntryName("orca-test-run-4242-abc")).toBe(4242);
    expect(parseOwnerPidFromEntryName("orca-s-4242-abc")).toBe(4242);
    expect(parseOwnerPidFromEntryName("orca-leaked-4242")).toBeNull();
    expect(parseOwnerPidFromEntryName("orca-test-run-0-abc")).toBeNull();
    expect(parseOwnerPidFromEntryName("orca-test-run-abc")).toBeNull();
  });
});
