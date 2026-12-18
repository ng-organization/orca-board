import { expect, it } from "vitest";
import {
  ORCA_DATA_DIR_ENV,
  ORCA_HOME_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_PORT_ENV,
  ORCA_STATE_DIR_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_STATE_HOME_ENV,
} from "../paths/data-locations.ts";
import { ORCA_ISOLATED_RUN_ENV } from "../paths/owner-copy.ts";
import { deriveRealVerifyHcSession } from "../paths/service-identity.ts";
import {
  HC_SESSION_ENV,
  HC_SOCKET_ENV,
  HC_TERMINAL_SOCKET_ENV,
  MAX_HERDR_SOCKET_PATH_BYTES,
  ORCA_BOARD_DIST_DIR_ENV,
  ORCA_NO_BROWSER_ENV,
  REAL_VERIFY_BOARD_DIST_SUBDIR,
  REAL_VERIFY_HC_STATE_SUBDIR,
  REAL_VERIFY_RUNTIME_DIR_PREFIX,
  REAL_VERIFY_RUNTIME_DIR_ROOT,
  buildRealVerifyEnv,
  deriveRealVerifyRuntimeDir,
  resolveRealVerifyRuntimeDir,
} from "./real-verify-env.ts";
import { XDG_RUNTIME_DIR_ENV } from "./test-isolation-env.ts";

it("builds isolated real-verify env without reading marker from process.env", () => {
  const savedMarker = process.env[ORCA_ISOLATED_RUN_ENV];
  Reflect.deleteProperty(process.env, ORCA_ISOLATED_RUN_ENV);
  try {
    const outer: Readonly<Record<string, string | undefined>> = {
      PATH: "/usr/bin:/bin",
      HOME: "/virtual/home",
      [XDG_CONFIG_HOME_ENV]: "/virtual/config",
      [XDG_STATE_HOME_ENV]: "/virtual/outer-xdg-state",
      [XDG_RUNTIME_DIR_ENV]: "/virtual/run",
      [ORCA_HOME_ENV]: "/virtual/outer-home",
      [ORCA_DATA_DIR_ENV]: "/virtual/outer-data",
      [ORCA_STATE_DIR_ENV]: "/virtual/outer-state",
      [ORCA_LOG_DIR_ENV]: "/virtual/outer-logs",
      [ORCA_PORT_ENV]: "51234",
      [HC_SOCKET_ENV]: "/virtual/run/herdr-core/default.sock",
      [HC_TERMINAL_SOCKET_ENV]: "/virtual/run/herdr-core/default.sock",
      HC_TERMINAL_ID: "t14h",
      HC_SCOPE: "local",
    };
    const instanceDir = "/virtual/cache/orca-board-verify/default";
    const result = buildRealVerifyEnv(instanceDir, outer);
    expect(result[ORCA_ISOLATED_RUN_ENV]).toBe("1");
    expect(result[ORCA_HOME_ENV]).toBe(instanceDir);
    expect(result[ORCA_DATA_DIR_ENV]).toBeUndefined();
    expect(result[ORCA_STATE_DIR_ENV]).toBeUndefined();
    expect(result[ORCA_LOG_DIR_ENV]).toBeUndefined();
    expect(result[HC_SESSION_ENV]).toBe(deriveRealVerifyHcSession(instanceDir));
    expect(result[HC_SOCKET_ENV]).toBeUndefined();
    expect(result[HC_TERMINAL_SOCKET_ENV]).toBeUndefined();
    expect(result[XDG_STATE_HOME_ENV]).toBe(
      `${instanceDir}/${REAL_VERIFY_HC_STATE_SUBDIR}`,
    );
    expect(result[XDG_RUNTIME_DIR_ENV]).toBe("/virtual/run");
    expect(result["HC_TERMINAL_ID"]).toBe("t14h");
    expect(result["HC_SCOPE"]).toBe("local");
    expect(result["HOME"]).toBe("/virtual/home");
    expect(result[XDG_CONFIG_HOME_ENV]).toBe("/virtual/config");
    expect(result[ORCA_PORT_ENV]).toBe("51234");
    expect(outer[ORCA_HOME_ENV]).toBe("/virtual/outer-home");
  } finally {
    if (savedMarker !== undefined) {
      process.env[ORCA_ISOLATED_RUN_ENV] = savedMarker;
    }
  }
});

it("overrides external HC_SESSION whether unset, empty, whitespace, default, or custom", () => {
  const instanceDir = "/virtual/cache/orca-board-verify/qa-1";
  const expected = deriveRealVerifyHcSession(instanceDir);
  for (const outerSession of [undefined, "", "   ", "default", "someone-else"]) {
    const result = buildRealVerifyEnv(instanceDir, {
      ...(outerSession !== undefined ? { [HC_SESSION_ENV]: outerSession } : {}),
    });
    expect(result[HC_SESSION_ENV]).toBe(expected);
  }
});

it("rejects blank orcaHome directory", () => {
  expect(() => buildRealVerifyEnv("   ", {})).toThrow(ORCA_HOME_ENV);
});

it("assigns a short per-instance XDG_RUNTIME_DIR when unset or inherited from another /tmp/ov-* instance", () => {
  const longInstanceDir =
    "/Users/example-developer/.cache/orca-board-verify/long-verification-instance-name";
  const resolved = resolveRealVerifyRuntimeDir(longInstanceDir, {}, 501);
  expect(resolved.owned).toBe(true);
  expect(resolved.dir).toBe(deriveRealVerifyRuntimeDir(longInstanceDir, 501));
  expect(resolved.dir.startsWith(`${REAL_VERIFY_RUNTIME_DIR_ROOT}/${REAL_VERIFY_RUNTIME_DIR_PREFIX}501-`)).toBe(true);

  const expectedForProcess = deriveRealVerifyRuntimeDir(longInstanceDir);
  const env = buildRealVerifyEnv(longInstanceDir, {});
  expect(env[XDG_RUNTIME_DIR_ENV]).toBe(expectedForProcess);
  const session = env[HC_SESSION_ENV] ?? "";
  const realMacSocketPath = `/private${expectedForProcess}/herdr-core/${session}.sock`;
  expect(Buffer.byteLength(realMacSocketPath, "utf8")).toBeLessThanOrEqual(
    MAX_HERDR_SOCKET_PATH_BYTES,
  );

  for (const inherited of [
    `${REAL_VERIFY_RUNTIME_DIR_ROOT}/${REAL_VERIFY_RUNTIME_DIR_PREFIX}501-deadbeef`,
    `/private${REAL_VERIFY_RUNTIME_DIR_ROOT}/${REAL_VERIFY_RUNTIME_DIR_PREFIX}501-deadbeef`,
    `${REAL_VERIFY_RUNTIME_DIR_ROOT}/${REAL_VERIFY_RUNTIME_DIR_PREFIX}501-deadbeef/sub`,
  ]) {
    const rederived = resolveRealVerifyRuntimeDir(
      longInstanceDir,
      { [XDG_RUNTIME_DIR_ENV]: inherited },
      501,
    );
    expect(rederived).toEqual({
      dir: deriveRealVerifyRuntimeDir(longInstanceDir, 501),
      owned: true,
    });
    expect(buildRealVerifyEnv(longInstanceDir, { [XDG_RUNTIME_DIR_ENV]: inherited })[XDG_RUNTIME_DIR_ENV]).toBe(
      expectedForProcess,
    );
  }

  const preserved = resolveRealVerifyRuntimeDir(
    longInstanceDir,
    { [XDG_RUNTIME_DIR_ENV]: "/run/user/1000" },
    1000,
  );
  expect(preserved).toEqual({ dir: "/run/user/1000", owned: false });
});

it("pins the board build into the instance directory (ignoring an outer value) and disables the desktop browser", () => {
  const instanceDir = "/virtual/cache/orca-board-verify/default";
  for (const outerDist of [undefined, "/virtual/outer-worktree/apps/board/dist"]) {
    const result = buildRealVerifyEnv(instanceDir, {
      ...(outerDist !== undefined ? { [ORCA_BOARD_DIST_DIR_ENV]: outerDist } : {}),
      [ORCA_NO_BROWSER_ENV]: "0",
    });
    expect(result[ORCA_BOARD_DIST_DIR_ENV]).toBe(`${instanceDir}/${REAL_VERIFY_BOARD_DIST_SUBDIR}`);
    expect(result[ORCA_NO_BROWSER_ENV]).toBe("1");
  }
});
