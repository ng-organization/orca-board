import { userInfo } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SERVER_PORT,
  DEFAULT_SERVICE_NAME,
  HC_SESSION_ENV,
  HC_SOCKET_ENV,
  HC_TERMINAL_SOCKET_ENV,
  ORCA_DATA_DIR_ENV,
  ORCA_HOME_ENV,
  ORCA_ISOLATED_RUN_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_PORT_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_URL_ENV,
  REAL_VERIFY_HC_STATE_SUBDIR,
  REAL_VERIFY_RUNTIME_DIR_PREFIX,
  REAL_VERIFY_RUNTIME_DIR_ROOT,
  XDG_CACHE_HOME_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_RUNTIME_DIR_ENV,
  XDG_STATE_HOME_ENV,
  deriveIsolatedPort,
  deriveIsolatedServiceIdentity,
  deriveRealVerifyHcSession,
  deriveRealVerifyRuntimeDir,
  ORCA_BOARD_DIST_DIR_ENV,
  ORCA_NO_BROWSER_ENV,
  REAL_VERIFY_BOARD_DIST_SUBDIR,
} from "@orca-board/host-runtime";
import { expect, it } from "vitest";
import {
  parseVerifyArgv,
  planRealVerifyRun,
  type PlanRealVerifyResult,
  type RealVerifyPlan,
} from "./real-verify-plan.ts";

const SAFE_ENV: Readonly<Record<string, string>> = {
  HOME: "/virtual/home",
  [XDG_CONFIG_HOME_ENV]: "/virtual/config",
  [XDG_CACHE_HOME_ENV]: "/virtual/cache",
};

function unwrapPlan(res: PlanRealVerifyResult): RealVerifyPlan {
  if (!res.ok) {
    throw new Error(`Expected ok plan, got refusal: ${res.reason}`);
  }
  return res.plan;
}

function unwrapRefusal(res: PlanRealVerifyResult, context: string): string {
  if (res.ok) {
    throw new Error(`Expected refusal for ${context}, got ok plan`);
  }
  return res.reason;
}

it("parses leading --, --instance forms, --clean, and --list without consuming orca flags", () => {
  expect(parseVerifyArgv(["--", "serve"])).toEqual({ ok: true, instanceName: "default", clean: false, list: false, orcaArgs: ["serve"] });
  expect(parseVerifyArgv(["--", "--instance", "qa-1", "service", "install"])).toEqual({ ok: true, instanceName: "qa-1", clean: false, list: false, orcaArgs: ["service", "install"] });
  expect(parseVerifyArgv(["--instance=qa-2", "--clean"])).toEqual({ ok: true, instanceName: "qa-2", clean: true, list: false, orcaArgs: [] });
  expect(parseVerifyArgv(["--list"])).toEqual({ ok: true, instanceName: "default", clean: false, list: true, orcaArgs: [] });
  expect(parseVerifyArgv(["--", "--url", "http://127.0.0.1:50000", "serve"])).toEqual({ ok: true, instanceName: "default", clean: false, list: false, orcaArgs: ["--url", "http://127.0.0.1:50000", "serve"] });
});

it("plans read-only --list and refuses combining --list with --clean or orca args", () => {
  const listPlan = unwrapPlan(planRealVerifyRun(["--list"], SAFE_ENV));
  expect(listPlan.list).toBe(true);
  expect(listPlan.clean).toBe(false);
  expect(listPlan.buildsBoard).toBe(false);
  expect(unwrapRefusal(planRealVerifyRun(["--list", "--clean"], SAFE_ENV), "--list --clean")).toContain("--list");
  expect(unwrapRefusal(planRealVerifyRun(["--list", "serve"], SAFE_ENV), "--list serve")).toContain("--list");
});

it("rejects invalid instance names, missing instance value, or duplicate --instance", () => {
  for (const bad of ["UPPER", "under_score", "dot.name", "../escape", "a/b", "-lead", ""]) {
    const res = parseVerifyArgv(["--instance", bad, "serve"]);
    expect(res.ok).toBe(false);
  }
  expect(parseVerifyArgv(["--instance"]).ok).toBe(false);
  expect(parseVerifyArgv(["--instance", "a", "--instance", "b", "serve"]).ok).toBe(false);
});

it("plans default and custom-port verification runs with isolated env", () => {
  const defaultPlan = unwrapPlan(
    planRealVerifyRun(["--", "serve"], {
      ...SAFE_ENV,
      [ORCA_HOME_ENV]: "/virtual/non-owner-home",
      [ORCA_DATA_DIR_ENV]: "/virtual/non-owner-data",
    }),
  );
  const expectedDir = "/virtual/cache/orca-board-verify/default";
  const expectedSession = deriveRealVerifyHcSession(expectedDir);
  expect(defaultPlan.instanceName).toBe("default");
  expect(defaultPlan.instanceDir).toBe(expectedDir);
  expect(defaultPlan.port).toBe(deriveIsolatedPort(expectedDir));
  expect(defaultPlan.serviceName).toBe(deriveIsolatedServiceIdentity(expectedDir).serviceName);
  expect(defaultPlan.hcSession).toBe(expectedSession);
  expect(defaultPlan.ignoredOuterHcSession).toBeNull();
  expect(defaultPlan.clean).toBe(false);
  expect(defaultPlan.orcaArgs).toEqual(["serve"]);
  expect(defaultPlan.verifyEnv[ORCA_HOME_ENV]).toBe(expectedDir);
  expect(defaultPlan.verifyEnv[ORCA_ISOLATED_RUN_ENV]).toBe("1");
  expect(defaultPlan.verifyEnv[ORCA_DATA_DIR_ENV]).toBeUndefined();
  expect(defaultPlan.verifyEnv[HC_SESSION_ENV]).toBe(expectedSession);
  expect(defaultPlan.verifyEnv[XDG_STATE_HOME_ENV]).toBe(
    join(expectedDir, REAL_VERIFY_HC_STATE_SUBDIR),
  );

  const customPortPlan = unwrapPlan(
    planRealVerifyRun(["serve"], {
      ...SAFE_ENV,
      [ORCA_PORT_ENV]: "51234",
    }),
  );
  expect(customPortPlan.port).toBe(51234);

  const cliPortPlan = unwrapPlan(
    planRealVerifyRun(["serve", "--port", "52345"], {
      ...SAFE_ENV,
      [ORCA_PORT_ENV]: "51234",
    }),
  );
  expect(cliPortPlan.port).toBe(52345);

  const inlineCliPortPlan = unwrapPlan(
    planRealVerifyRun(["service", "install", "--port=53456"], {
      ...SAFE_ENV,
      [ORCA_URL_ENV]: "   ",
    }),
  );
  expect(inlineCliPortPlan.port).toBe(53456);

  const passthroughAfterSeparator = unwrapPlan(
    planRealVerifyRun(["run", "claude", "--", "--name", "worker-1"], SAFE_ENV),
  );
  expect(passthroughAfterSeparator.orcaArgs).toEqual([
    "run",
    "claude",
    "--",
    "--name",
    "worker-1",
  ]);
});

it("assigns owned XDG_RUNTIME_DIR when unset or inherited from /tmp/ov-* and preserves external dirs", () => {
  const defaultPlan = unwrapPlan(planRealVerifyRun(["serve"], SAFE_ENV));
  const expectedDir = "/virtual/cache/orca-board-verify/default";
  const expectedOwnedRuntime = deriveRealVerifyRuntimeDir(expectedDir);
  expect(defaultPlan.ownedRuntimeDir).toBe(expectedOwnedRuntime);
  expect(defaultPlan.verifyEnv[XDG_RUNTIME_DIR_ENV]).toBe(expectedOwnedRuntime);

  const preservedRuntimePlan = unwrapPlan(
    planRealVerifyRun(["serve"], {
      ...SAFE_ENV,
      [XDG_RUNTIME_DIR_ENV]: "/run/user/1000",
    }),
  );
  expect(preservedRuntimePlan.ownedRuntimeDir).toBeNull();
  expect(preservedRuntimePlan.verifyEnv[XDG_RUNTIME_DIR_ENV]).toBe("/run/user/1000");

  const inheritedOvDir = `${REAL_VERIFY_RUNTIME_DIR_ROOT}/${REAL_VERIFY_RUNTIME_DIR_PREFIX}501-deadbeef`;
  const isolatedFromOtherInstance = unwrapPlan(
    planRealVerifyRun(["--instance", "qa-2", "serve"], {
      ...SAFE_ENV,
      [XDG_RUNTIME_DIR_ENV]: inheritedOvDir,
    }),
  );
  const expectedQa2Runtime = deriveRealVerifyRuntimeDir("/virtual/cache/orca-board-verify/qa-2");
  expect(isolatedFromOtherInstance.ownedRuntimeDir).toBe(expectedQa2Runtime);
  expect(isolatedFromOtherInstance.ownedRuntimeDir).not.toBe(inheritedOvDir);
  expect(isolatedFromOtherInstance.verifyEnv[XDG_RUNTIME_DIR_ENV]).toBe(expectedQa2Runtime);
});

it("records non-empty external HC_SESSION as ignored and strips redirecting socket vars", () => {
  const defaultSock = "/virtual/run/herdr-core/default.sock";
  const withDefault = unwrapPlan(
    planRealVerifyRun(["--instance", "qa-1", "serve"], {
      ...SAFE_ENV,
      [HC_SESSION_ENV]: "default",
      [HC_SOCKET_ENV]: defaultSock,
      [HC_TERMINAL_SOCKET_ENV]: defaultSock,
    }),
  );
  const expectedDir = "/virtual/cache/orca-board-verify/qa-1";
  const expectedSession = deriveRealVerifyHcSession(expectedDir);
  expect(withDefault.hcSession).toBe(expectedSession);
  expect(withDefault.ignoredOuterHcSession).toBe("default");
  expect(withDefault.verifyEnv[HC_SESSION_ENV]).toBe(expectedSession);
  expect(withDefault.verifyEnv[HC_SOCKET_ENV]).toBeUndefined();
  expect(withDefault.verifyEnv[HC_TERMINAL_SOCKET_ENV]).toBeUndefined();

  const withBlank = unwrapPlan(
    planRealVerifyRun(["--instance", "qa-1", "serve"], {
      ...SAFE_ENV,
      [HC_SESSION_ENV]: "   ",
    }),
  );
  expect(withBlank.hcSession).toBe(expectedSession);
  expect(withBlank.ignoredOuterHcSession).toBeNull();
  expect(withBlank.verifyEnv[HC_SESSION_ENV]).toBe(expectedSession);
});

it("refuses owner-copy collisions via env vars and CLI flags including inline --flag=value", () => {
  const sysHome = userInfo().homedir;
  const ownerConfig = join(sysHome, ".config", DEFAULT_SERVICE_NAME);
  const ownerData = join(sysHome, ".local", "share", DEFAULT_SERVICE_NAME);
  const ownerState = join(sysHome, ".local", "state", DEFAULT_SERVICE_NAME);
  const ownerLog = join(ownerState, "logs");
  const ownerPort = String(DEFAULT_SERVER_PORT);

  const cases: readonly {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly needles: readonly string[];
  }[] = [
    { argv: ["serve"], env: { ...SAFE_ENV, [ORCA_HOME_ENV]: "" }, needles: [ORCA_HOME_ENV] },
    { argv: ["serve"], env: { ...SAFE_ENV, [ORCA_HOME_ENV]: "   " }, needles: [ORCA_HOME_ENV] },
    { argv: ["serve"], env: { ...SAFE_ENV, [ORCA_HOME_ENV]: ownerData }, needles: [ORCA_HOME_ENV] },
    { argv: ["serve"], env: { ...SAFE_ENV, [ORCA_DATA_DIR_ENV]: ownerData }, needles: [ORCA_DATA_DIR_ENV] },
    { argv: ["serve"], env: { ...SAFE_ENV, [ORCA_STATE_DIR_ENV]: ownerState }, needles: [ORCA_STATE_DIR_ENV] },
    { argv: ["serve"], env: { ...SAFE_ENV, [ORCA_LOG_DIR_ENV]: ownerLog }, needles: [ORCA_LOG_DIR_ENV] },
    { argv: ["serve"], env: { ...SAFE_ENV, [ORCA_PORT_ENV]: ownerPort }, needles: [ownerPort] },
    { argv: ["serve"], env: { ...SAFE_ENV, [ORCA_URL_ENV]: `http://127.0.0.1:${ownerPort}` }, needles: [ownerPort, "--instance"] },
    { argv: ["serve", `--orca-home=${ownerConfig}`], env: SAFE_ENV, needles: ["--orca-home", "--instance"] },
    { argv: ["serve", `--port=${ownerPort}`], env: SAFE_ENV, needles: [ownerPort] },
    { argv: [`--url=http://localhost:${ownerPort}`, "serve"], env: SAFE_ENV, needles: [ownerPort, "--instance"] },
    { argv: ["service", "install", `--name=${DEFAULT_SERVICE_NAME}`], env: SAFE_ENV, needles: ["--name", "--instance"] },
    { argv: ["--clean", "serve"], env: SAFE_ENV, needles: ["--clean"] },
    { argv: [], env: SAFE_ENV, needles: ["verify:real"] },
  ];

  for (const item of cases) {
    const reason = unwrapRefusal(planRealVerifyRun(item.argv, item.env), JSON.stringify(item));
    for (const needle of item.needles) {
      expect(reason).toContain(needle);
    }
  }
});

it("refuses non-colliding --orca-home, --name, --url, and ORCA_URL and points to --instance", () => {
  const cases: readonly {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly source: string;
  }[] = [
    { argv: ["service", "install", "--orca-home", "/virtual/elsewhere"], env: SAFE_ENV, source: "--orca-home" },
    { argv: ["service", "install", "--orca-home=/virtual/elsewhere"], env: SAFE_ENV, source: "--orca-home" },
    { argv: ["--orca-home", "/virtual/elsewhere", "serve"], env: SAFE_ENV, source: "--orca-home" },
    { argv: ["serve", "--orca-home="], env: SAFE_ENV, source: "--orca-home" },
    { argv: ["serve", "--orca-home"], env: SAFE_ENV, source: "--orca-home" },
    { argv: ["service", "install", "--name", "verify-elsewhere"], env: SAFE_ENV, source: "--name" },
    { argv: ["service", "install", "--name=verify-elsewhere"], env: SAFE_ENV, source: "--name" },
    { argv: ["service", "install", "--name"], env: SAFE_ENV, source: "--name" },
    { argv: ["--url", "http://127.0.0.1:51234", "serve"], env: SAFE_ENV, source: "--url" },
    { argv: ["--url=http://127.0.0.1:51234", "serve"], env: SAFE_ENV, source: "--url" },
    { argv: ["serve", "--url", "https://example.test"], env: SAFE_ENV, source: "--url" },
    { argv: ["serve", "--url"], env: SAFE_ENV, source: "--url" },
    { argv: ["serve"], env: { ...SAFE_ENV, [ORCA_URL_ENV]: "http://127.0.0.1:51234" }, source: ORCA_URL_ENV },
    { argv: ["service", "install"], env: { ...SAFE_ENV, [ORCA_URL_ENV]: "https://example.test" }, source: ORCA_URL_ENV },
    { argv: ["--clean"], env: { ...SAFE_ENV, [ORCA_URL_ENV]: "http://127.0.0.1:51234" }, source: ORCA_URL_ENV },
  ];

  for (const item of cases) {
    const reason = unwrapRefusal(planRealVerifyRun(item.argv, item.env), JSON.stringify(item));
    expect(reason).toContain(item.source);
    expect(reason).toContain("--instance");
  }
});

it("builds the board into the instance directory for serve and service install only, never for a stand-in server or other commands", () => {
  const instanceDir = "/virtual/cache/orca-board-verify/default";
  const boardDistDir = join(instanceDir, REAL_VERIFY_BOARD_DIST_SUBDIR);
  const outerDist = "/virtual/worktree/apps/board/dist";
  const serve = unwrapPlan(planRealVerifyRun(["serve"], { ...SAFE_ENV, [ORCA_BOARD_DIST_DIR_ENV]: outerDist }));
  expect(serve.boardDistDir).toBe(boardDistDir);
  expect(serve.buildsBoard).toBe(true);
  expect(serve.verifyEnv[ORCA_BOARD_DIST_DIR_ENV]).toBe(boardDistDir);
  expect(serve.verifyEnv[ORCA_NO_BROWSER_ENV]).toBe("1");
  expect(unwrapPlan(planRealVerifyRun(["service", "install"], SAFE_ENV)).buildsBoard).toBe(true);
  expect(unwrapPlan(planRealVerifyRun(["open"], SAFE_ENV)).buildsBoard).toBe(false);
  expect(unwrapPlan(planRealVerifyRun(["service", "status"], SAFE_ENV)).buildsBoard).toBe(false);
  expect(unwrapPlan(planRealVerifyRun(["--clean"], SAFE_ENV)).buildsBoard).toBe(false);
  expect(
    unwrapPlan(planRealVerifyRun(["serve"], { ...SAFE_ENV, ORCA_SERVER_ENTRY: "/virtual/stub.js" })).buildsBoard,
  ).toBe(false);
});

it("does not build the board for help flags, which print usage without starting the backend", () => {
  for (const args of [["serve", "--help"], ["serve", "-h"], ["service", "install", "--help"]]) {
    expect(unwrapPlan(planRealVerifyRun(args, SAFE_ENV)).buildsBoard).toBe(false);
  }
});
