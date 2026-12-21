import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import setupTestRunnerIsolation, {
  type TestRunnerIsolationProjectLike,
} from "./test-runner-isolation-global-setup.ts";

const ACTIVE_ISOLATION_KEY = Symbol.for("orca-board.test-runner-isolation.active-run");
const SAVED_ENV_KEYS = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "TMPDIR",
  "TMP",
  "TEMP",
  "DBUS_SESSION_BUS_ADDRESS",
  "ORCA_ISOLATED_RUN",
  "ORCA_SHORT_SOCKET_DIR",
  "ORCA_SHORT_SOCKET_BASE_DIR",
  "ORCA_TEST_COMPILE_CACHE_DIR",
  "ORCA_TEST_CLEANUP_STALE_MS",
  "NODE_COMPILE_CACHE",
  "NPM_CONFIG_CACHE",
  "COREPACK_HOME",
  "MISE_DATA_DIR",
  "MISE_CACHE_DIR",
  "PLAYWRIGHT_BROWSERS_PATH",
] as const;

interface EnvSnapshot {
  readonly values: ReadonlyMap<string, string | undefined>;
  readonly active: unknown;
}

function captureState(): EnvSnapshot {
  const values = new Map<string, string | undefined>();
  for (const key of SAVED_ENV_KEYS) {
    values.set(key, process.env[key]);
  }
  return { values, active: Reflect.get(globalThis, ACTIVE_ISOLATION_KEY) };
}

function restoreState(snapshot: EnvSnapshot): void {
  for (const [key, value] of snapshot.values) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  if (snapshot.active === undefined) {
    Reflect.deleteProperty(globalThis, ACTIVE_ISOLATION_KEY);
  } else {
    Reflect.set(globalThis, ACTIVE_ISOLATION_KEY, snapshot.active);
  }
}

function createFakeProject(): {
  readonly project: TestRunnerIsolationProjectLike;
  readonly closeHandlers: Array<() => Promise<void>>;
} {
  const closeHandlers: Array<() => Promise<void>> = [];
  const project: TestRunnerIsolationProjectLike = {
    vitest: {
      onClose(fn: () => Promise<void>): void {
        closeHandlers.push(fn);
      },
    },
  };
  return { project, closeHandlers };
}

interface SandboxDirs {
  readonly sandboxDir: string;
  readonly sysTmp: string;
  readonly shortBase: string;
}

function createSandbox(): SandboxDirs {
  const sandboxDir = mkdtempSync(join(tmpdir(), "orca-gs-singleton-"));
  const sysTmp = join(sandboxDir, "sys-tmp");
  const shortBase = join(sandboxDir, "short-base");
  const cacheDir = join(sandboxDir, "cache");
  for (const dir of [sysTmp, shortBase, cacheDir]) mkdirSync(dir, { recursive: true });
  Reflect.deleteProperty(globalThis, ACTIVE_ISOLATION_KEY);
  process.env["TMPDIR"] = sysTmp;
  process.env["TMP"] = sysTmp;
  process.env["TEMP"] = sysTmp;
  process.env["ORCA_SHORT_SOCKET_BASE_DIR"] = shortBase;
  process.env["ORCA_TEST_COMPILE_CACHE_DIR"] = cacheDir;
  Reflect.deleteProperty(process.env, "ORCA_TEST_CLEANUP_STALE_MS");
  return { sandboxDir, sysTmp, shortBase };
}

describe("setupTestRunnerIsolation promise singleton", () => {
  let saved: EnvSnapshot;
  let dirs: SandboxDirs;

  beforeEach(() => {
    saved = captureState();
    dirs = createSandbox();
  });

  afterEach(() => {
    restoreState(saved);
    rmSync(dirs.sandboxDir, { recursive: true, force: true });
  });

  it("initializes only once and shares one runRoot under concurrent re-entry, then clears on close", async () => {
    const first = createFakeProject();
    const second = createFakeProject();

    const p1 = setupTestRunnerIsolation(first.project);
    const p2 = setupTestRunnerIsolation(second.project);
    expect(Reflect.get(globalThis, ACTIVE_ISOLATION_KEY)).toBe(p1);
    await Promise.all([p1, p2]);

    const runDirs = readdirSync(dirs.sysTmp).filter((name) => name.startsWith("orca-test-run-"));
    const shortDirs = readdirSync(dirs.shortBase).filter((name) => name.startsWith("orca-s-"));
    expect(runDirs).toHaveLength(1);
    expect(shortDirs).toHaveLength(1);

    const runRoot = dirname(process.env["HOME"] ?? "");
    expect(runRoot).toBe(join(dirs.sysTmp, runDirs[0] ?? ""));
    expect(process.env["TMPDIR"]).toBe(join(runRoot, "tmp"));
    expect(first.closeHandlers).toHaveLength(1);
    expect(second.closeHandlers).toHaveLength(0);

    await first.closeHandlers[0]?.();
    expect(Reflect.get(globalThis, ACTIVE_ISOLATION_KEY)).toBeUndefined();
    expect(existsSync(runRoot)).toBe(false);
    expect(existsSync(join(dirs.shortBase, shortDirs[0] ?? ""))).toBe(false);
  });

  it("clears the singleton promise when initialization rejects so a later call retries cleanly", async () => {
    process.env["ORCA_TEST_CLEANUP_STALE_MS"] = "not-a-number";
    const failed = createFakeProject();
    await expect(setupTestRunnerIsolation(failed.project)).rejects.toThrow(/ORCA_TEST_CLEANUP_STALE_MS/u);
    expect(Reflect.get(globalThis, ACTIVE_ISOLATION_KEY)).toBeUndefined();

    Reflect.deleteProperty(process.env, "ORCA_TEST_CLEANUP_STALE_MS");
    const recovered = createFakeProject();
    await setupTestRunnerIsolation(recovered.project);
    expect(recovered.closeHandlers).toHaveLength(1);
    await recovered.closeHandlers[0]?.();
    expect(Reflect.get(globalThis, ACTIVE_ISOLATION_KEY)).toBeUndefined();
  });
});
