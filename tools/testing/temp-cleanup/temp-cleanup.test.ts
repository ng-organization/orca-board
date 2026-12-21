import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ORCA_SHORT_SOCKET_BASE_DIR_ENV,
  ORCA_TEST_CLEANUP_STALE_MS_ENV,
  ORCA_TEST_COMPILE_CACHE_DIR_ENV,
  ORCA_TEST_COMPILE_CACHE_MAX_BYTES_ENV,
  loadTempCleanupDefaults,
  resolveDefaultCompileCacheDir,
  resolveTempCleanupConfig,
} from "./temp-cleanup-config.ts";
import {
  forceRemoveDir,
  forceRemoveDirSync,
  getTreeLatestMtimeMs,
  isPidAlive,
  pruneCompileCacheDir,
} from "./temp-cleanup-fs.ts";
import {
  RUN_META_FILE_NAME,
  checkNoNewOrcaEntries,
  formatRunMeta,
  takeOrcaEntriesSnapshot,
} from "./temp-cleanup-run.ts";

const WORK_DIRS: string[] = [];

async function makeTempWork(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-temp-cleanup-unit-"));
  WORK_DIRS.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of WORK_DIRS.splice(0)) {
    if (existsSync(dir)) {
      await forceRemoveDir(dir);
    }
  }
});

describe("temp-cleanup-config", () => {
  it("loads repository defaults with 6-hour stale threshold and positive compile cache cap", () => {
    const defaults = loadTempCleanupDefaults();
    expect(defaults.staleMs).toBe(6 * 60 * 60 * 1000);
    expect(defaults.compileCacheMaxBytes).toBeGreaterThan(0);
  });

  it("rejects malformed or invalid config TOML", async () => {
    const work = await makeTempWork();
    const badSyntax = join(work, "bad.toml");
    await writeFile(badSyntax, "unknown_key = 1\n", "utf8");
    expect(() => loadTempCleanupDefaults(badSyntax)).toThrow(/Invalid line/u);

    const badFields = join(work, "bad-fields.toml");
    await writeFile(badFields, "stale_ms = -1\ncompile_cache_max_bytes = 100\n", "utf8");
    expect(() => loadTempCleanupDefaults(badFields)).toThrow(/stale_ms/u);

    const missing = join(work, "missing.toml");
    await writeFile(missing, "stale_ms = 0\n", "utf8");
    expect(() => loadTempCleanupDefaults(missing)).toThrow(/compile_cache_max_bytes/u);
  });

  it("accepts zero and valid integer env overrides, rejects invalid ones naming the env var", () => {
    const zero = resolveTempCleanupConfig({
      [ORCA_TEST_CLEANUP_STALE_MS_ENV]: "0",
      [ORCA_TEST_COMPILE_CACHE_MAX_BYTES_ENV]: "0",
      [ORCA_TEST_COMPILE_CACHE_DIR_ENV]: "/var/cache/orca-compile-test",
      [ORCA_SHORT_SOCKET_BASE_DIR_ENV]: "/tmp",
    });
    expect(zero.staleMs).toBe(0);
    expect(zero.compileCacheMaxBytes).toBe(0);
    expect(zero.compileCacheDir).toBe("/var/cache/orca-compile-test");
    expect(zero.shortSocketBaseDir).toBe("/tmp");

    for (const bad of ["", "abc", "-1", "1.5", "10ms", " 10"]) {
      expect(() => resolveTempCleanupConfig({ [ORCA_TEST_CLEANUP_STALE_MS_ENV]: bad }))
        .toThrow(new RegExp(ORCA_TEST_CLEANUP_STALE_MS_ENV, "u"));
      expect(() => resolveTempCleanupConfig({ [ORCA_TEST_COMPILE_CACHE_MAX_BYTES_ENV]: bad }))
        .toThrow(new RegExp(ORCA_TEST_COMPILE_CACHE_MAX_BYTES_ENV, "u"));
    }

    expect(() => resolveTempCleanupConfig({ [ORCA_TEST_COMPILE_CACHE_DIR_ENV]: "relative/cache" }))
      .toThrow(new RegExp(ORCA_TEST_COMPILE_CACHE_DIR_ENV, "u"));
    expect(() => resolveTempCleanupConfig({ [ORCA_SHORT_SOCKET_BASE_DIR_ENV]: "relative/short" }))
      .toThrow(new RegExp(ORCA_SHORT_SOCKET_BASE_DIR_ENV, "u"));
  });

  it("resolves fixed absolute default compile cache dir per platform", () => {
    expect(isAbsolute(resolveDefaultCompileCacheDir({}, "darwin"))).toBe(true);
    expect(isAbsolute(resolveDefaultCompileCacheDir({}, "linux"))).toBe(true);
    expect(isAbsolute(resolveDefaultCompileCacheDir({}, "win32"))).toBe(true);
  });
});

describe("temp-cleanup-fs", () => {
  it("removes trees containing read-only subdirectories both async and sync", async () => {
    const work = await makeTempWork();
    const asyncTarget = join(work, "ro-async");
    await mkdir(join(asyncTarget, "locked"), { recursive: true });
    await writeFile(join(asyncTarget, "locked", "a.txt"), "x", "utf8");
    await chmod(join(asyncTarget, "locked"), 0o500);
    await forceRemoveDir(asyncTarget);
    expect(existsSync(asyncTarget)).toBe(false);

    const syncTarget = join(work, "ro-sync");
    await mkdir(join(syncTarget, "locked"), { recursive: true });
    await writeFile(join(syncTarget, "locked", "b.txt"), "y", "utf8");
    await chmod(join(syncTarget, "locked"), 0o500);
    forceRemoveDirSync(syncTarget);
    expect(existsSync(syncTarget)).toBe(false);
  });

  it("computes the latest mtime across nested entries", async () => {
    const work = await makeTempWork();
    const tree = join(work, "tree");
    const nested = join(tree, "sub");
    const file = join(nested, "note.txt");
    await mkdir(nested, { recursive: true });
    await writeFile(file, "hi", "utf8");
    const older = new Date(Date.now() - 10_000_000);
    const newer = new Date(Date.now() - 1_000);
    await utimes(tree, older, older);
    await utimes(nested, older, older);
    await utimes(file, newer, newer);
    const latest = await getTreeLatestMtimeMs(tree);
    expect(latest).not.toBeNull();
    expect(Math.abs((latest ?? 0) - newer.getTime())).toBeLessThan(2000);
  });

  it("prunes oldest compile cache files down to low watermark", async () => {
    const work = await makeTempWork();
    const cacheDir = join(work, "ccache");
    const oldSub = join(cacheDir, "old");
    await mkdir(oldSub, { recursive: true });
    const f1 = join(oldSub, "1.cache");
    const f2 = join(cacheDir, "2.cache");
    const f3 = join(cacheDir, "3.cache");
    await writeFile(f1, Buffer.alloc(400, 1));
    await writeFile(f2, Buffer.alloc(400, 2));
    await writeFile(f3, Buffer.alloc(400, 3));
    const t0 = Date.now() - 30_000;
    await utimes(f1, new Date(t0), new Date(t0));
    await utimes(f2, new Date(t0 + 10_000), new Date(t0 + 10_000));
    await utimes(f3, new Date(t0 + 20_000), new Date(t0 + 20_000));

    expect((await pruneCompileCacheDir(cacheDir, 2_000)).removedFiles).toBe(0);
    expect((await pruneCompileCacheDir(cacheDir, 900)).afterBytes).toBeLessThanOrEqual(450);
    expect([existsSync(f1), existsSync(f2), existsSync(f3), existsSync(oldSub)]).toEqual([false, false, true, false]);
  });

  it("checks current pid alive and invalid pid dead", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(0)).toBe(false);
  });
});

describe("temp-cleanup-run snapshot", () => {
  it("detects only newly added orca-* entries in snapshot comparison", async () => {
    const work = await makeTempWork();
    const sys = join(work, "sys");
    const shortBase = join(work, "short");
    await mkdir(join(sys, "orca-existing"), { recursive: true });
    await mkdir(shortBase, { recursive: true });

    const snap = await takeOrcaEntriesSnapshot(sys, shortBase);
    expect(await checkNoNewOrcaEntries(snap)).toBeNull();

    await rm(join(sys, "orca-existing"), { recursive: true, force: true });
    expect(await checkNoNewOrcaEntries(snap)).toBeNull();

    await mkdir(join(sys, "orca-leaked-1"), { recursive: true });
    await mkdir(join(shortBase, "orca-s-leaked-2"), { recursive: true });
    const msg = await checkNoNewOrcaEntries(snap);
    expect(msg).not.toBeNull();
    expect(msg).toContain("orca-leaked-1");
    expect(msg).toContain("orca-s-leaked-2");
  });

  it("ignores concurrent live vitest runs while flagging own or dead-process leftovers", async () => {
    const work = await makeTempWork();
    const sys = join(work, "sys");
    const shortBase = join(work, "short");
    await Promise.all([mkdir(sys, { recursive: true }), mkdir(shortBase, { recursive: true })]);
    const snap = await takeOrcaEntriesSnapshot(sys, shortBase);

    const writeMeta = async (name: string, pid: number): Promise<void> => {
      const dir = join(shortBase, name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, RUN_META_FILE_NAME), formatRunMeta({ pid, uid: null, shortSocketDir: null }), "utf8");
    };
    await writeMeta("orca-s-other-live", 2222);
    expect(await checkNoNewOrcaEntries(snap, { currentPid: 1111, checkPidAlive: (pid) => pid === 2222 })).toBeNull();

    await writeMeta("orca-s-own", 1111);
    await writeMeta("orca-s-dead", 3333);
    const msg = await checkNoNewOrcaEntries(snap, { currentPid: 1111, checkPidAlive: (pid) => pid === 2222 || pid === 1111 });
    expect(msg).not.toBeNull();
    expect(msg).not.toContain("orca-s-other-live");
    expect(msg).toContain("orca-s-own");
    expect(msg).toContain("orca-s-dead");
  });

  it("ignores concurrent live pid dirs without meta yet while flagging ownerless orca-leaked-*", async () => {
    const work = await makeTempWork();
    const sys = join(work, "sys");
    const shortBase = join(work, "short");
    await Promise.all([mkdir(sys, { recursive: true }), mkdir(shortBase, { recursive: true })]);
    const snap = await takeOrcaEntriesSnapshot(sys, shortBase);

    await mkdir(join(sys, "orca-test-run-2222-creating"), { recursive: true });
    await mkdir(join(shortBase, "orca-s-2222-creating"), { recursive: true });
    expect(await checkNoNewOrcaEntries(snap, { currentPid: 1111, checkPidAlive: (pid) => pid === 2222 })).toBeNull();

    await mkdir(join(sys, "orca-leaked-noowner"), { recursive: true });
    await mkdir(join(sys, "orca-test-run-1111-own"), { recursive: true });
    await mkdir(join(shortBase, "orca-s-3333-dead"), { recursive: true });
    const msg = await checkNoNewOrcaEntries(snap, { currentPid: 1111, checkPidAlive: (pid) => pid === 2222 || pid === 1111 });
    expect(msg).not.toBeNull();
    expect(msg).not.toContain("orca-test-run-2222-creating");
    expect(msg).not.toContain("orca-s-2222-creating");
    expect(msg).toContain("orca-leaked-noowner");
    expect(msg).toContain("orca-test-run-1111-own");
    expect(msg).toContain("orca-s-3333-dead");
  });
});

describe("temp-cleanup-run live parent tmpdir guard", () => {
  it("skips systemTmpDir scan inside a live parent run root while still checking shortSocketBaseDir", async () => {
    const work = await makeTempWork();
    const parentRun = join(work, "orca-test-run-2222-parent");
    const parentTmp = join(parentRun, "tmp");
    const shortBase = join(work, "short");
    await Promise.all([mkdir(parentTmp, { recursive: true }), mkdir(shortBase, { recursive: true })]);
    await writeFile(join(parentRun, RUN_META_FILE_NAME), formatRunMeta({ pid: 2222, uid: null, shortSocketDir: null }), "utf8");

    const snap = await takeOrcaEntriesSnapshot(parentTmp, shortBase);
    await mkdir(join(parentTmp, "orca-fake-herdr-sibling"), { recursive: true });
    await mkdir(join(parentTmp, "orca-u5-642-sibling"), { recursive: true });

    const opts = { currentPid: 1111, checkPidAlive: (pid: number) => pid === 2222 || pid === 1111 };
    expect(await checkNoNewOrcaEntries(snap, opts)).toBeNull();

    await mkdir(join(shortBase, "orca-s-leaked-short"), { recursive: true });
    const msg = await checkNoNewOrcaEntries(snap, opts);
    expect(msg).not.toBeNull();
    expect(msg).not.toContain("orca-fake-herdr-sibling");
    expect(msg).not.toContain("orca-u5-642-sibling");
    expect(msg).toContain("orca-s-leaked-short");
  });

  it("strictly flags leaks for dead parent run, own run, and ordinary sandbox dirs", async () => {
    const work = await makeTempWork();
    const shortBase = join(work, "short");
    await mkdir(shortBase, { recursive: true });
    const opts = { currentPid: 1111, checkPidAlive: (pid: number) => pid === 2222 || pid === 1111 };

    const cases = [
      { dir: join(work, "orca-test-run-3333-dead", "tmp"), metaPid: 3333 },
      { dir: join(work, "orca-test-run-1111-own", "tmp"), metaPid: 1111 },
      { dir: join(work, "orca-1101-work-abc", "sys"), metaPid: null },
      { dir: join(work, "orca-889-prebuilt-abc", "tmp"), metaPid: null },
    ];
    for (const item of cases) {
      await mkdir(item.dir, { recursive: true });
      if (item.metaPid !== null) {
        await writeFile(
          join(item.dir, "..", RUN_META_FILE_NAME),
          formatRunMeta({ pid: item.metaPid, uid: null, shortSocketDir: null }),
          "utf8",
        );
      }
      const snap = await takeOrcaEntriesSnapshot(item.dir, shortBase);
      await mkdir(join(item.dir, "orca-leaked-entry"), { recursive: true });
      const msg = await checkNoNewOrcaEntries(snap, opts);
      expect(msg, `expected leak error for ${item.dir}`).not.toBeNull();
      expect(msg).toContain("orca-leaked-entry");
    }
  });
});
