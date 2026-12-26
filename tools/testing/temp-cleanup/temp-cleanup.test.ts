import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ORCA_ISOLATED_RUN_ENV } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { checkNoNewOrcaEntries, takeOrcaEntriesSnapshot } from "./temp-cleanup-leak-check.ts";
import { RUN_META_FILE_NAME, formatRunMeta } from "./temp-cleanup-run.ts";

const vanishOnCheck = vi.hoisted(() => ({ target: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrappedLstatSync = new Proxy(actual.lstatSync, {
    apply(target, thisArg, argArray: readonly unknown[]) {
      const path = argArray[0];
      if (vanishOnCheck.target.length > 0 && path === vanishOnCheck.target) {
        const removing = vanishOnCheck.target;
        vanishOnCheck.target = "";
        actual.rmSync(removing, { recursive: true, force: true });
      }
      const result: unknown = Reflect.apply(target, thisArg, argArray);
      return result;
    },
  });
  return {
    ...actual,
    lstatSync: wrappedLstatSync,
  };
});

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

describe("temp-cleanup-config 编译缓存目录沿用外层", () => {
  it("#1729 隔离运行里继承到绝对路径的 NODE_COMPILE_CACHE 就沿用，不跟着用例的 XDG_CACHE_HOME 走", () => {
    const config = resolveTempCleanupConfig(
      { [ORCA_ISOLATED_RUN_ENV]: "1", NODE_COMPILE_CACHE: "/var/cache/outer", XDG_CACHE_HOME: "/var/tmp/case/cache" },
      { platform: "linux" },
    );
    expect(config.compileCacheDir).toBe("/var/cache/outer");
  });

  it("#1729 不是隔离运行就不沿用继承到的 NODE_COMPILE_CACHE，照旧用平台默认", () => {
    const env = { NODE_COMPILE_CACHE: "/var/cache/developer-own", XDG_CACHE_HOME: "/var/tmp/case/cache" };
    expect(resolveTempCleanupConfig(env, { platform: "linux" }).compileCacheDir)
      .toBe(resolveDefaultCompileCacheDir(env, "linux"));
  });

  it("#1729 隔离运行里继承到的不是绝对路径就不沿用，照旧用平台默认", () => {
    const env = { [ORCA_ISOLATED_RUN_ENV]: "1", NODE_COMPILE_CACHE: "relative/cache", XDG_CACHE_HOME: "/var/tmp/case/cache" };
    expect(resolveTempCleanupConfig(env, { platform: "linux" }).compileCacheDir)
      .toBe(resolveDefaultCompileCacheDir(env, "linux"));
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

  it("treats EPERM as alive and ESRCH as dead when probing a pid", () => {
    const spy = vi.spyOn(process, "kill");
    try {
      spy.mockImplementationOnce(() => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
      expect(isPidAlive(424242)).toBe(true);

      spy.mockImplementationOnce(() => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      });
      expect(isPidAlive(424242)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

interface LeakSandbox {
  readonly sys: string;
  readonly shortBase: string;
}

const LIVE_OTHER_PID = 2222;
const DEAD_PID = 3333;
const CURRENT_PID = 1111;
const judgedAs = (...ownPaths: readonly string[]): Parameters<typeof checkNoNewOrcaEntries>[1] => ({
  ownPaths: new Set(ownPaths),
  currentPid: CURRENT_PID,
  checkPidAlive: (pid) => pid === LIVE_OTHER_PID || pid === CURRENT_PID,
});
const CLEAN = { leakMessage: null, hints: [] };

/** 路径先解开符号链接：账上和名单上的路径都按真实路径比。 */
async function makeLeakSandbox(): Promise<LeakSandbox> {
  const work = await realpath(await makeTempWork());
  const dirs = { sys: join(work, "sys"), shortBase: join(work, "short") };
  await Promise.all([mkdir(dirs.sys), mkdir(dirs.shortBase)]);
  return dirs;
}

async function writeOwnerMeta(dir: string, pid: number): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, RUN_META_FILE_NAME), formatRunMeta({ pid, uid: null, shortSocketDir: null }), "utf8");
}

describe("temp-cleanup leak check", () => {
  it("fails only for newly added entries in this run's ledger and hints about the rest", async () => {
    const { sys, shortBase } = await makeLeakSandbox();
    await mkdir(join(sys, "orca-existing"));
    const snap = await takeOrcaEntriesSnapshot(sys, shortBase);
    expect(await checkNoNewOrcaEntries(snap, judgedAs(join(sys, "orca-existing")))).toEqual(CLEAN);

    await rm(join(sys, "orca-existing"), { recursive: true, force: true });
    expect(await checkNoNewOrcaEntries(snap, judgedAs())).toEqual(CLEAN);

    await Promise.all([mkdir(join(sys, "orca-own-1")), mkdir(join(shortBase, "orca-s-own-2")), writeFile(join(sys, "orca-other.lock"), "x")]);
    const { leakMessage, hints } = await checkNoNewOrcaEntries(snap, judgedAs(join(sys, "orca-own-1"), join(shortBase, "orca-s-own-2")));
    expect(leakMessage).toContain("orca-own-1");
    expect(leakMessage).toContain("orca-s-own-2");
    expect(leakMessage).not.toContain("orca-other.lock");
    expect(hints).toEqual([expect.stringMatching(/orca-other\.lock .*neither its name nor its metadata/u)]);
  });

  it("judges by metadata owner: live other run is silent, dead other run is a hint, current pid is a leak", async () => {
    const { sys, shortBase } = await makeLeakSandbox();
    const snap = await takeOrcaEntriesSnapshot(sys, shortBase);
    await writeOwnerMeta(join(shortBase, "orca-s-other-live"), LIVE_OTHER_PID);
    expect(await checkNoNewOrcaEntries(snap, judgedAs())).toEqual(CLEAN);

    await writeOwnerMeta(join(shortBase, "orca-s-own"), CURRENT_PID);
    await writeOwnerMeta(join(shortBase, "orca-s-dead"), DEAD_PID);
    const { leakMessage, hints } = await checkNoNewOrcaEntries(snap, judgedAs());
    expect(leakMessage).toContain("orca-s-own");
    expect(leakMessage).not.toMatch(/orca-s-other-live|orca-s-dead/u);
    expect(hints).toEqual([expect.stringMatching(/orca-s-dead .*3333 has exited/u)]);
  });

  it("judges by the pid in the name when there is no metadata yet, and lets the ledger override a live or dead owner", async () => {
    const { sys, shortBase } = await makeLeakSandbox();
    const snap = await takeOrcaEntriesSnapshot(sys, shortBase);
    await Promise.all([mkdir(join(sys, "orca-test-run-2222-creating")), mkdir(join(shortBase, "orca-s-2222-creating"))]);
    expect(await checkNoNewOrcaEntries(snap, judgedAs())).toEqual(CLEAN);

    await Promise.all([mkdir(join(sys, "orca-test-run-1111-own")), mkdir(join(shortBase, "orca-s-3333-dead"))]);
    const byName = await checkNoNewOrcaEntries(snap, judgedAs());
    expect(byName.leakMessage).toContain("orca-test-run-1111-own");
    expect(byName.leakMessage).not.toMatch(/2222|3333/u);
    expect(byName.hints).toEqual([expect.stringContaining("orca-s-3333-dead")]);

    const byLedger = await checkNoNewOrcaEntries(snap, judgedAs(join(sys, "orca-test-run-2222-creating"), join(shortBase, "orca-s-3333-dead")));
    expect(byLedger.leakMessage).toContain("orca-test-run-2222-creating");
    expect(byLedger.leakMessage).toContain("orca-s-3333-dead");
    expect(byLedger.hints).toEqual([]);
  });

  it("only hints when another owner's metadata cannot be read", async () => {
    const { sys, shortBase } = await makeLeakSandbox();
    const snap = await takeOrcaEntriesSnapshot(sys, shortBase);
    await mkdir(join(sys, "orca-odd", RUN_META_FILE_NAME), { recursive: true });
    const { leakMessage, hints } = await checkNoNewOrcaEntries(snap, judgedAs());
    expect(leakMessage).toBeNull();
    expect(hints).toEqual([expect.stringMatching(/orca-odd .*metadata cannot be read/u)]);
  });

  it("ignores an unproven entry that disappears before ownership judgment finishes", async () => {
    const { sys, shortBase } = await makeLeakSandbox();
    const snap = await takeOrcaEntriesSnapshot(sys, shortBase);
    const racing = join(sys, "orca-racing-vanish");
    await mkdir(racing);
    vanishOnCheck.target = racing;
    try {
      expect(await checkNoNewOrcaEntries(snap, judgedAs())).toEqual(CLEAN);
    } finally {
      vanishOnCheck.target = "";
    }
  });
});

describe("temp-cleanup leak check inside another run's tmp", () => {
  it("stays quiet about siblings of a live parent run but still fails for its own entries", async () => {
    const { sys: work, shortBase } = await makeLeakSandbox();
    const parentRun = join(work, "orca-test-run-2222-parent");
    const parentTmp = join(parentRun, "tmp");
    await writeOwnerMeta(parentRun, LIVE_OTHER_PID);
    await mkdir(parentTmp);
    const snap = await takeOrcaEntriesSnapshot(parentTmp, shortBase);
    await mkdir(join(parentTmp, "orca-fake-herdr-sibling"));
    expect(await checkNoNewOrcaEntries(snap, judgedAs())).toEqual(CLEAN);

    await Promise.all([mkdir(join(parentTmp, "orca-own-nested")), mkdir(join(shortBase, "orca-s-unowned"))]);
    const { leakMessage, hints } = await checkNoNewOrcaEntries(snap, judgedAs(join(parentTmp, "orca-own-nested")));
    expect(leakMessage).toContain("orca-own-nested");
    expect(leakMessage).not.toContain("orca-fake-herdr-sibling");
    expect(hints).toEqual([expect.stringContaining("orca-s-unowned")]);
  });

  it("names every unproven entry for a dead parent run, own run, and ordinary sandbox dirs", async () => {
    const { sys: work, shortBase } = await makeLeakSandbox();
    const cases = [
      { dir: join(work, "orca-test-run-3333-dead", "tmp"), metaPid: DEAD_PID },
      { dir: join(work, "orca-test-run-1111-own", "tmp"), metaPid: CURRENT_PID },
      { dir: join(work, "orca-1101-work-abc", "sys"), metaPid: null },
    ];
    for (const item of cases) {
      await mkdir(item.dir, { recursive: true });
      if (item.metaPid !== null) await writeOwnerMeta(join(item.dir, ".."), item.metaPid);
      const snap = await takeOrcaEntriesSnapshot(item.dir, shortBase);
      const entry = join(item.dir, "orca-entry");
      await mkdir(entry);
      const unproven = await checkNoNewOrcaEntries(snap, judgedAs());
      expect(unproven, item.dir).toEqual({ leakMessage: null, hints: [expect.stringContaining(entry)] });
      expect((await checkNoNewOrcaEntries(snap, judgedAs(entry))).leakMessage, item.dir).toContain("orca-entry");
    }
  });
});
