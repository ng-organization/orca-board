import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DBUS_SESSION_BUS_ADDRESS_ENV,
  DEFAULT_ISOLATED_RUN_MARKER,
  HOME_ENV,
  ORCA_DATA_DIR_ENV,
  ORCA_HOME_ENV,
  ORCA_ISOLATED_RUN_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_PORT_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_URL_ENV,
  XDG_CACHE_HOME_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_DATA_HOME_ENV,
  XDG_RUNTIME_DIR_ENV,
  XDG_STATE_HOME_ENV,
  applyIsolatedTestEnvToProcess,
  buildIsolatedTestEnv,
  patchSubprocessIsolationEnv,
  resolveSystemHomeDir,
} from "../index.ts";

describe("buildIsolatedTestEnv", () => {
  it("points HOME, XDG dirs, XDG_RUNTIME_DIR under root, scrubs ORCA_* vars, sets marker and fake dbus", () => {
    const root = "/tmp/orca-iso-unit-root";
    const built = buildIsolatedTestEnv(root, {
      baseEnv: {
        PATH: "/usr/bin:/bin",
        [ORCA_HOME_ENV]: "/outside/home",
        [ORCA_DATA_DIR_ENV]: "/outside/data",
        [ORCA_STATE_DIR_ENV]: "/outside/state",
        [ORCA_LOG_DIR_ENV]: "/outside/logs",
        [ORCA_PORT_ENV]: "12345",
        [ORCA_URL_ENV]: "http://127.0.0.1:12345/",
      },
    });

    expect(built.dirs).toEqual({
      rootDir: root,
      homeDir: join(root, "home"),
      xdgConfigHome: join(root, "xdg", "config"),
      xdgDataHome: join(root, "xdg", "data"),
      xdgStateHome: join(root, "xdg", "state"),
      xdgCacheHome: join(root, "xdg", "cache"),
      xdgRuntimeDir: join(root, "run"),
      tmpDir: join(root, "tmp"),
      dbusSessionBusAddress: `unix:path=${join(root, "run", "no-such-bus")}`,
    });
    expect(built.env["PATH"]).toBe("/usr/bin:/bin");
    expect(built.env[HOME_ENV]).toBe(built.dirs.homeDir);
    expect(built.env[XDG_CONFIG_HOME_ENV]).toBe(built.dirs.xdgConfigHome);
    expect(built.env[XDG_DATA_HOME_ENV]).toBe(built.dirs.xdgDataHome);
    expect(built.env[XDG_STATE_HOME_ENV]).toBe(built.dirs.xdgStateHome);
    expect(built.env[XDG_CACHE_HOME_ENV]).toBe(built.dirs.xdgCacheHome);
    expect(built.env[XDG_RUNTIME_DIR_ENV]).toBe(built.dirs.xdgRuntimeDir);
    expect(built.env["TMPDIR"]).toBe(built.dirs.tmpDir);
    expect(built.env["TMP"]).toBe(built.dirs.tmpDir);
    expect(built.env["TEMP"]).toBe(built.dirs.tmpDir);
    expect(built.env[DBUS_SESSION_BUS_ADDRESS_ENV]).toBe(built.dirs.dbusSessionBusAddress);
    expect(built.env[ORCA_ISOLATED_RUN_ENV]).toBe(DEFAULT_ISOLATED_RUN_MARKER);
    expect(built.env[ORCA_HOME_ENV]).toBeUndefined();
    expect(built.env[ORCA_DATA_DIR_ENV]).toBeUndefined();
    expect(built.env[ORCA_STATE_DIR_ENV]).toBeUndefined();
    expect(built.env[ORCA_LOG_DIR_ENV]).toBeUndefined();
    expect(built.env[ORCA_PORT_ENV]).toBeUndefined();
    expect(built.env[ORCA_URL_ENV]).toBeUndefined();
  });

  it("rejects empty root directory", () => {
    expect(() => buildIsolatedTestEnv("   ")).toThrow(/non-empty/u);
  });
});

describe("applyIsolatedTestEnvToProcess", () => {
  it("mutates target env object in place and deletes outside ORCA_* keys", () => {
    const target: Record<string, string | undefined> = {
      PATH: "/bin",
      [ORCA_HOME_ENV]: "/outside",
      [ORCA_URL_ENV]: "http://127.0.0.1:9999",
    };
    const applied = applyIsolatedTestEnvToProcess("/tmp/orca-iso-apply", target, {
      markerValue: "test-run",
    });

    expect(applied.markerValue).toBe("test-run");
    expect(target[HOME_ENV]).toBe("/tmp/orca-iso-apply/home");
    expect(target[ORCA_ISOLATED_RUN_ENV]).toBe("test-run");
    expect(Object.hasOwn(target, ORCA_HOME_ENV)).toBe(false);
    expect(Object.hasOwn(target, ORCA_URL_ENV)).toBe(false);
    expect(target["PATH"]).toBe("/bin");
  });

  it("deletes an outside CLAUDE_CONFIG_DIR but keeps one the test sets afterwards, for itself and its subprocesses", () => {
    const target: Record<string, string | undefined> = { PATH: "/bin", CLAUDE_CONFIG_DIR: "/outside/claude" };
    const applied = applyIsolatedTestEnvToProcess("/tmp/orca-iso-claude", target);
    expect(Object.hasOwn(target, "CLAUDE_CONFIG_DIR")).toBe(false);

    const ownDir = join(applied.dirs.tmpDir, "own-claude");
    target["CLAUDE_CONFIG_DIR"] = ownDir;
    const patched = patchSubprocessIsolationEnv(target, {
      markerValue: applied.markerValue,
      fallbackRuntimeDir: applied.dirs.xdgRuntimeDir,
      dbusSessionBusAddress: applied.dirs.dbusSessionBusAddress,
    });
    expect(target["CLAUDE_CONFIG_DIR"]).toBe(ownDir);
    expect(patched["CLAUDE_CONFIG_DIR"]).toBe(ownDir);
  });

  it("deletes an outside AGY_SWAP_HOME but keeps one the test sets afterwards", () => {
    const target: Record<string, string | undefined> = { PATH: "/bin", AGY_SWAP_HOME: "/outside/agy-swap" };
    const applied = applyIsolatedTestEnvToProcess("/tmp/orca-iso-agy", target);
    expect(Object.hasOwn(target, "AGY_SWAP_HOME")).toBe(false);

    const ownDir = join(applied.dirs.tmpDir, "own-agy-swap");
    target["AGY_SWAP_HOME"] = ownDir;
    const patched = patchSubprocessIsolationEnv(target, {
      markerValue: applied.markerValue,
      fallbackRuntimeDir: applied.dirs.xdgRuntimeDir,
      dbusSessionBusAddress: applied.dirs.dbusSessionBusAddress,
    });
    expect(patched["AGY_SWAP_HOME"]).toBe(ownDir);
  });
});

describe("patchSubprocessIsolationEnv", () => {
  const fallbackRuntimeDir = "/tmp/orca-test-file-123/run";
  const dbusAddress = `unix:path=${join(fallbackRuntimeDir, "no-such-bus")}`;

  it("replaces DBUS_SESSION_BUS_ADDRESS when present, leaves it absent when omitted, and always fills marker and XDG_RUNTIME_DIR", () => {
    const inputWithDbus: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      [ORCA_ISOLATED_RUN_ENV]: "",
      [DBUS_SESSION_BUS_ADDRESS_ENV]: "unix:path=/run/user/1000/bus",
    };
    const patchedWithDbus = patchSubprocessIsolationEnv(inputWithDbus, {
      markerValue: "1",
      fallbackRuntimeDir,
      dbusSessionBusAddress: dbusAddress,
    });

    expect(patchedWithDbus["PATH"]).toBe("/usr/bin");
    expect(patchedWithDbus[ORCA_ISOLATED_RUN_ENV]).toBe("1");
    expect(patchedWithDbus[DBUS_SESSION_BUS_ADDRESS_ENV]).toBe(dbusAddress);
    expect(patchedWithDbus[XDG_RUNTIME_DIR_ENV]).toBe(fallbackRuntimeDir);
    expect(inputWithDbus[ORCA_ISOLATED_RUN_ENV]).toBe("");

    const patchedWithoutDbus = patchSubprocessIsolationEnv(
      { PATH: "/usr/bin" },
      { markerValue: "1", fallbackRuntimeDir, dbusSessionBusAddress: dbusAddress },
    );
    expect(patchedWithoutDbus[ORCA_ISOLATED_RUN_ENV]).toBe("1");
    expect(patchedWithoutDbus[DBUS_SESSION_BUS_ADDRESS_ENV]).toBeUndefined();
    expect(patchedWithoutDbus[XDG_RUNTIME_DIR_ENV]).toBe(fallbackRuntimeDir);
  });

  it("replaces real user runtime dir and system home runtime dir, while preserving custom temporary runtime dir", () => {
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "1000";
    const fromRealUid = patchSubprocessIsolationEnv(
      { PATH: "/usr/bin", [XDG_RUNTIME_DIR_ENV]: `/run/user/${uid}` },
      { markerValue: "1", fallbackRuntimeDir, dbusSessionBusAddress: dbusAddress },
    );
    expect(fromRealUid[XDG_RUNTIME_DIR_ENV]).toBe(fallbackRuntimeDir);

    const fromSysHome = patchSubprocessIsolationEnv(
      { PATH: "/usr/bin", [XDG_RUNTIME_DIR_ENV]: join(resolveSystemHomeDir(), "rt") },
      { markerValue: "1", fallbackRuntimeDir, dbusSessionBusAddress: dbusAddress },
    );
    expect(fromSysHome[XDG_RUNTIME_DIR_ENV]).toBe(fallbackRuntimeDir);

    const fromExtraReal = patchSubprocessIsolationEnv(
      { PATH: "/usr/bin", [XDG_RUNTIME_DIR_ENV]: "/var/custom-real-runtime/sub" },
      {
        markerValue: "1",
        fallbackRuntimeDir,
        dbusSessionBusAddress: dbusAddress,
        realRuntimeDirs: ["/var/custom-real-runtime"],
      },
    );
    expect(fromExtraReal[XDG_RUNTIME_DIR_ENV]).toBe(fallbackRuntimeDir);

    const customTmp = "/tmp/orca-custom-test-rt";
    const keptCustom = patchSubprocessIsolationEnv(
      { PATH: "/usr/bin", [XDG_RUNTIME_DIR_ENV]: customTmp },
      { markerValue: "1", fallbackRuntimeDir, dbusSessionBusAddress: dbusAddress },
    );
    expect(keptCustom[XDG_RUNTIME_DIR_ENV]).toBe(customTmp);
  });
});

describe("patchSubprocessIsolationEnv temp and cache filling", () => {
  const fallbackRuntimeDir = "/tmp/orca-test-file-123/run";
  const dbusAddress = `unix:path=${join(fallbackRuntimeDir, "no-such-bus")}`;

  it("fills TMPDIR/TMP/TEMP, ORCA_SHORT_SOCKET_DIR, and NODE_COMPILE_CACHE when missing while preserving valid absolute overrides", () => {
    const fallbackTmpDir = "/tmp/orca-test-file-123/tmp";
    const shortSocketDir = "/tmp/orca-s-abc";
    const nodeCompileCacheDir = "/var/cache/orca-node-compile";
    const patched = patchSubprocessIsolationEnv(
      { PATH: "/usr/bin" },
      {
        markerValue: "1",
        fallbackRuntimeDir,
        dbusSessionBusAddress: dbusAddress,
        fallbackTmpDir,
        shortSocketDir,
        nodeCompileCacheDir,
      },
    );
    expect(patched["TMPDIR"]).toBe(fallbackTmpDir);
    expect(patched["TMP"]).toBe(fallbackTmpDir);
    expect(patched["TEMP"]).toBe(fallbackTmpDir);
    expect(patched["ORCA_SHORT_SOCKET_DIR"]).toBe(shortSocketDir);
    expect(patched["NODE_COMPILE_CACHE"]).toBe(nodeCompileCacheDir);

    const preserved = patchSubprocessIsolationEnv(
      { PATH: "/usr/bin", TMPDIR: "/tmp/custom-link-tmp", NODE_COMPILE_CACHE: "/tmp/custom-cache" },
      {
        markerValue: "1",
        fallbackRuntimeDir,
        dbusSessionBusAddress: dbusAddress,
        fallbackTmpDir,
        shortSocketDir,
        nodeCompileCacheDir,
      },
    );
    expect(preserved["TMPDIR"]).toBe("/tmp/custom-link-tmp");
    expect(preserved["TMP"]).toBe(fallbackTmpDir);
    expect(preserved["TEMP"]).toBe(fallbackTmpDir);
    expect(preserved["NODE_COMPILE_CACHE"]).toBe("/tmp/custom-cache");
  });
});
