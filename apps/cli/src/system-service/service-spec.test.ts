import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createI18nCliTranslator } from "../shared/messages.ts";
import {
  LAUNCHCTL_TIMEOUT_MS,
  inspectDarwinServiceSchedulingCheck,
  parseLaunchctlPrintOutput,
  parseLaunchctlSpawnType,
  parseLaunchdPlistProcessType,
  parseLaunchdPlistSessionType,
  parseLingerOutput,
  parseSystemctlShowOutput,
  rewriteLaunchdPlistProcessType,
} from "./service-parsers.ts";
import { defaultIsProcessAlive, type CommandExecResult, type ServicePlatformAdapter } from "./service-platform.ts";
import {
  DARWIN_SERVICE_PROCESS_TYPE,
  buildServiceEnvironment,
  normalizeServicePlatform,
  renderLaunchdPlist,
  renderSystemdEnvFile,
  renderSystemdUnit,
  resolveManagedInstallPaths,
  resolveManagedInstallRoot,
  resolveServiceFiles,
  resolveServiceIdentity,
  validateServiceName,
} from "./service-spec.ts";

it("resolves default, isolated ORCA_HOME, and custom service identities safely", () => {
  expect(normalizeServicePlatform("linux")).toBe("linux");
  expect(normalizeServicePlatform("darwin")).toBe("darwin");
  expect(normalizeServicePlatform("win32")).toBeNull();

  const def = resolveServiceIdentity({ isolated: false });
  expect(def).toEqual({
    ok: true,
    identity: {
      serviceName: "orca-board",
      systemdUnit: "orca-board.service",
      darwinLabel: "io.orca-board.server",
    },
  });

  const iso1 = resolveServiceIdentity({ isolated: true, orcaHome: "/tmp/orca-iso-a" });
  const iso2 = resolveServiceIdentity({ isolated: true, orcaHome: "/tmp/orca-iso-b" });
  if (!iso1.ok || !iso2.ok) {
    throw new Error("Expected isolated identities to resolve");
  }
  expect(iso1.identity.serviceName).toMatch(/^orca-board-[0-9a-f]{8}$/u);
  expect(iso1.identity.darwinLabel).toMatch(/^io\.orca-board\.s-[0-9a-f]{8}$/u);
  expect(iso1.identity.serviceName).not.toBe(iso2.identity.serviceName);

  expect(validateServiceName("temp-svc_1")).toBe("temp-svc_1");
  expect(validateServiceName("../escape")).toBeNull();
  expect(validateServiceName("bad/name")).toBeNull();
  expect(validateServiceName("foo.service")).toBeNull();
  expect(validateServiceName("foo.plist")).toBeNull();
});

it("builds sanitized service environment and merges PATH without leaking secrets or terminal ids", () => {
  const env = buildServiceEnvironment({
    platform: "darwin",
    homeDir: "/Users/example",
    nodePath: "/opt/custom-node/bin/node",
    orcaHome: "/tmp/orca-test-home",
    portOverride: 49123,
    env: {
      HOME: "/Users/example",
      PATH: "/usr/bin:/bin",
      HC_SESSION: "isolated-hc-sess",
      ORCA_HC_BIN: "/Users/example/.local/bin/hc",
      ORCA_TAILSCALE_BIN: "/opt/homebrew/bin/tailscale",
      ORCA_TAILSCALE_APP_BIN: "/tmp/fake-app/tailscale",
      ORCA_OWNER_TOKEN: "orca_secret_owner_token_12345",
      ORCA_TOKEN: "orca_secret_role_token_12345",
      ORCA_TOKEN_FILE: "/tmp/secret-token.json",
      HC_TERMINAL_ID: "t99",
      TRACEPARENT: "00-abc",
      UNRELATED_API_KEY: "sk-secret",
    },
  });

  expect(env["ORCA_SERVICE_MODE"]).toBe("1");
  expect(env["ORCA_HOME"]).toBe("/tmp/orca-test-home");
  expect(env["ORCA_PORT"]).toBe("49123");
  expect(env["HC_SESSION"]).toBe("isolated-hc-sess");
  expect(env["ORCA_HC_BIN"]).toBe("/Users/example/.local/bin/hc");
  expect(env["ORCA_TAILSCALE_BIN"]).toBe("/opt/homebrew/bin/tailscale");
  expect(env["ORCA_TAILSCALE_APP_BIN"]).toBe("/tmp/fake-app/tailscale");
  expect(env["PATH"]).toContain("/opt/custom-node/bin");
  expect(env["PATH"]).toContain("/Users/example/.local/bin");
  expect(env["PATH"]).toContain("/opt/homebrew/bin");
  expect(env["ORCA_OWNER_TOKEN"]).toBeUndefined();
  expect(env["ORCA_TOKEN"]).toBeUndefined();
  expect(env["ORCA_TOKEN_FILE"]).toBeUndefined();
  expect(env["HC_TERMINAL_ID"]).toBeUndefined();
  expect(env["TRACEPARENT"]).toBeUndefined();
  expect(env["UNRELATED_API_KEY"]).toBeUndefined();
});

it("passes ORCA_BOARD_DIST_DIR through and resolves a relative path to absolute", () => {
  const base = { platform: "darwin", homeDir: "/Users/example", nodePath: "/opt/node/bin/node", orcaHome: "/tmp/orca-test-home" } as const;
  const absolute = buildServiceEnvironment({ ...base, env: { ORCA_BOARD_DIST_DIR: "/tmp/board-dist" } });
  expect(absolute["ORCA_BOARD_DIST_DIR"]).toBe("/tmp/board-dist");
  const relative = buildServiceEnvironment({ ...base, env: { ORCA_BOARD_DIST_DIR: "rel/board-dist" } });
  expect(relative["ORCA_BOARD_DIST_DIR"]).toBe(resolve("rel/board-dist"));
});

it("renders Linux systemd unit and envfile with unquoted EnvironmentFile and ADR 0013 logging", () => {
  const idRes = resolveServiceIdentity({ explicitName: "orca-test", isolated: false });
  if (!idRes.ok) throw new Error("Expected valid service identity");

  const linuxFiles = resolveServiceFiles({
    platform: "linux",
    homeDir: "/home/alice",
    env: { XDG_CONFIG_HOME: "/home/alice/.cfg" },
    stateDir: "/tmp/state",
    identity: idRes.identity,
  });
  expect(linuxFiles.serviceFile).toBe("/home/alice/.cfg/systemd/user/orca-test.service");
  expect(linuxFiles.envFile).toBe("/tmp/state/orca-test.env");

  const unit = renderSystemdUnit({
    platform: "linux",
    identity: idRes.identity,
    paths: linuxFiles,
    nodePath: "/opt/node 26/bin/node",
    serverEntryPath: "/opt/app/100%/server.js",
    environment: { PATH: "/usr/bin", ORCA_SERVICE_MODE: "1" },
  });
  expect(unit).toContain("EnvironmentFile=/tmp/state/orca-test.env");
  expect(unit).not.toContain('EnvironmentFile="');
  expect(unit).toContain('ExecStart="/opt/node 26/bin/node" "/opt/app/100%%/server.js"');
  expect(unit).toContain("KillMode=mixed");
  expect(unit).toContain("KillSignal=SIGTERM");
  expect(unit).toContain("TimeoutStopSec=15s");
  expect(unit).toContain("Restart=on-failure");
  expect(unit).toContain("StartLimitBurst=5");
  expect(unit).toContain("StandardOutput=null");
  expect(unit).toContain("StandardError=journal");
  expect(unit).toContain("WantedBy=default.target");

  const envFileText = renderSystemdEnvFile({ B_KEY: 'v"1', A_KEY: "line1\nline2" });
  expect(envFileText).toBe('A_KEY="line1\\nline2"\nB_KEY="v\\"1"\n');
});

it("renders macOS launchd plist with XML escaping, KeepAlive on failure, and /dev/null stdio", () => {
  const idRes = resolveServiceIdentity({ explicitName: "orca-test", isolated: false });
  if (!idRes.ok) throw new Error("Expected valid service identity");

  const darwinFiles = resolveServiceFiles({
    platform: "darwin",
    homeDir: "/Users/alice",
    env: {},
    stateDir: "/tmp/state",
    identity: idRes.identity,
  });
  expect(darwinFiles.serviceFile).toBe("/Users/alice/Library/LaunchAgents/io.orca-board.orca-test.plist");
  expect(darwinFiles.envFile).toBeNull();

  const plist = renderLaunchdPlist({
    platform: "darwin",
    identity: idRes.identity,
    paths: darwinFiles,
    nodePath: "/opt/homebrew/bin/node",
    serverEntryPath: "/Users/alice/app&co/index.js",
    environment: { ORCA_SERVICE_MODE: "1", PATH: "/opt/homebrew/bin:/usr/bin" },
  });
  expect(plist).toContain("<string>io.orca-board.orca-test</string>");
  expect(plist).toContain("<string>/Users/alice/app&amp;co/index.js</string>");
  expect(plist).toContain("<key>SuccessfulExit</key>");
  expect(plist).toContain("<false/>");
  expect(plist).toContain("<key>ThrottleInterval</key>");
  expect(plist).toContain("<integer>2</integer>");
  expect(plist).toContain("<key>ExitTimeOut</key>");
  expect(plist).toContain("<integer>15</integer>");
  expect(plist).toContain("<key>StandardOutPath</key>");
  expect(plist).toContain("<string>/dev/null</string>");
  expect(parseLaunchdPlistProcessType(plist)).toBe(DARWIN_SERVICE_PROCESS_TYPE);
  expect(plist).not.toMatch(/<key>ProcessType<\/key>\s*<string>Background<\/string>/u);
  expect(plist).not.toContain("LimitLoadToSessionType");

  const bgPlist = renderLaunchdPlist(
    {
      platform: "darwin",
      identity: idRes.identity,
      paths: darwinFiles,
      nodePath: "/opt/homebrew/bin/node",
      serverEntryPath: "/Users/alice/app&co/index.js",
      environment: { ORCA_SERVICE_MODE: "1" },
    },
    { limitLoadToSessionType: "Background" },
  );
  expect(bgPlist).toMatch(/<key>LimitLoadToSessionType<\/key>\s*<string>Background<\/string>/u);
  expect(parseLaunchdPlistProcessType(bgPlist)).toBe(DARWIN_SERVICE_PROCESS_TYPE);
  expect(parseLaunchdPlistSessionType(bgPlist)).toBe("Background");
  expect(parseLaunchdPlistSessionType(plist)).toBeNull();
});

it("resolves managed install root safely and omits ORCA_BOARD_DIST_DIR inside install root", () => {
  expect(resolveManagedInstallRoot({})).toBeNull();
  expect(resolveManagedInstallRoot({ ORCA_INSTALL_ROOT: "   " })).toBeNull();
  expect(resolveManagedInstallRoot({ ORCA_INSTALL_ROOT: "relative/install" })).toBeNull();
  expect(resolveManagedInstallRoot({ ORCA_INSTALL_ROOT: "/tmp/orca-managed/" })).toBe("/tmp/orca-managed");
  expect(resolveManagedInstallPaths("/tmp/orca-managed")).toEqual({
    nodePath: "/tmp/orca-managed/current/bin/node",
    serverEntryPath: "/tmp/orca-managed/current/app/apps/server/src/index.ts",
  });

  const base = { platform: "linux", homeDir: "/home/alice", nodePath: "/tmp/orca-managed/current/bin/node" } as const;
  const inside = buildServiceEnvironment({
    ...base,
    env: { ORCA_INSTALL_ROOT: "/tmp/orca-managed", ORCA_BOARD_DIST_DIR: "/tmp/orca-managed/current/app/apps/board/dist" },
  });
  expect(inside["ORCA_INSTALL_ROOT"]).toBe("/tmp/orca-managed");
  expect(inside["ORCA_BOARD_DIST_DIR"]).toBeUndefined();

  const outside = buildServiceEnvironment({
    ...base,
    env: { ORCA_INSTALL_ROOT: "/tmp/orca-managed", ORCA_BOARD_DIST_DIR: "/tmp/custom-board-dist" },
  });
  expect(outside["ORCA_BOARD_DIST_DIR"]).toBe("/tmp/custom-board-dist");

  const sibling = buildServiceEnvironment({
    ...base,
    env: { ORCA_INSTALL_ROOT: "/tmp/orca-managed", ORCA_BOARD_DIST_DIR: "/tmp/orca-managed2/dist" },
  });
  expect(sibling["ORCA_BOARD_DIST_DIR"]).toBe("/tmp/orca-managed2/dist");
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("defaultIsProcessAlive returns false for ESRCH and true for EPERM", () => {
  vi.spyOn(process, "kill").mockImplementationOnce(() => {
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  });
  expect(defaultIsProcessAlive(999_999)).toBe(false);

  vi.spyOn(process, "kill").mockImplementationOnce(() => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  });
  expect(defaultIsProcessAlive(999_999)).toBe(true);
});

it("parses systemctl show, loginctl linger, and launchctl print outputs", () => {
  expect(
    parseSystemctlShowOutput(
      "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=12345\nExecMainStatus=0\n",
    ),
  ).toEqual({
    loadState: "loaded",
    activeState: "active",
    subState: "running",
    unitFileState: "enabled",
    mainPid: 12345,
    execMainStatus: 0,
  });

  expect(parseLingerOutput("Linger=yes\n")).toBe(true);
  expect(parseLingerOutput("Linger=no\n")).toBe(false);
  expect(parseLingerOutput("Other=1\n")).toBeNull();

  expect(
    parseLaunchctlPrintOutput(
      "\tstate = running\n\truns = 2\n\tpid = 92895\n\tlast exit code = 0\n\t\tstate = active\n",
    ),
  ).toEqual({
    state: "running",
    pid: 92895,
    lastExitCode: 0,
  });

  expect(parseLaunchctlSpawnType("\tstate = running\n\tspawn type = interactive (4)\n")).toBe("interactive (4)");
  expect(parseLaunchctlSpawnType("\tstate = running\n\tspawn type = background (5)\n")).toBe("background (5)");
  expect(parseLaunchctlSpawnType("\tstate = running\n")).toBeNull();
});

it("rewrites legacy launchd plist ProcessType edge cases while preserving all other keys", () => {
  const legacyBg = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>io.orca-board.server</string>\n  <key>ProcessType</key>\n  <string>Background</string>\n  <key>LimitLoadToSessionType</key>\n  <string>Background</string>\n</dict>\n</plist>\n';
  const fromBg = rewriteLaunchdPlistProcessType(legacyBg);
  expect({ changed: fromBg.changed, pt: parseLaunchdPlistProcessType(fromBg.content), st: parseLaunchdPlistSessionType(fromBg.content) }).toEqual({ changed: true, pt: "Interactive", st: "Background" });
  expect(rewriteLaunchdPlistProcessType(fromBg.content)).toEqual({ changed: false, content: fromBg.content });
  const fromStd = rewriteLaunchdPlistProcessType(legacyBg.replace("<string>Background</string>", "<string>Standard</string>"));
  expect({ changed: fromStd.changed, pt: parseLaunchdPlistProcessType(fromStd.content), st: parseLaunchdPlistSessionType(fromStd.content) }).toEqual({ changed: true, pt: "Interactive", st: "Background" });
  const fromEmpty = rewriteLaunchdPlistProcessType(legacyBg.replace("<string>Background</string>", "<string/>"));
  expect({ changed: fromEmpty.changed, pt: parseLaunchdPlistProcessType(fromEmpty.content) }).toEqual({ changed: true, pt: "Interactive" });
  const crlfTab = '<?xml version="1.0" encoding="UTF-8"?>\r\n<plist version="1.0">\r\n<dict>\r\n\t<key>Label</key>\r\n\t<string>io.orca-board.server</string>\r\n</dict>\r\n</plist>\r\n';
  const fromCrlf = rewriteLaunchdPlistProcessType(crlfTab);
  expect(fromCrlf.changed).toBe(true);
  expect(fromCrlf.content).toContain("\t<key>ProcessType</key>\r\n\t<string>Interactive</string>\r\n</dict>");
  const malformed = "<plist><dict><key>Label</key><string>x</string>";
  expect(rewriteLaunchdPlistProcessType(malformed)).toEqual({ changed: false, content: malformed });
});

it("doctor scheduling check warns on launchctl print query failure and uses clean missing-key copy", async () => {
  const timeouts: number[] = [];
  const makeCtx = (plistText: string, res: CommandExecResult) => {
    const adapter: ServicePlatformAdapter = {
      platform: "darwin", execPath: "/opt/node", getUid: () => 501,
      runCommand: (bin, args, timeoutMs) => { if (bin === "launchctl" && args[0] === "print") timeouts.push(timeoutMs); return Promise.resolve(res); },
      writeFileAtomic: () => Promise.resolve(), readFileIfExists: () => Promise.resolve(plistText),
      removeFileIfExists: () => Promise.resolve(false), fileExists: () => Promise.resolve(true),
      fetchImpl: () => Promise.reject(new Error("unused")), sleep: () => Promise.resolve(), nowMs: () => 0,
    };
    const identity = { serviceName: "orca-board", systemdUnit: "orca-board.service", darwinLabel: "io.orca-board.server" };
    return { spec: { platform: "darwin" as const, identity, paths: { unitDir: "/u", serviceFile: "/u/p.plist", envFile: null }, nodePath: "/opt/node", serverEntryPath: "/s.js", environment: {} }, homeDir: "/h", baseUrl: "http://127.0.0.1:1", port: 1, logDir: "/l", explicitPortOverride: false, timeoutMs: 5000, adapter };
  };
  const interactivePlist = "<plist><dict><key>ProcessType</key><string>Interactive</string></dict></plist>";
  const zh = createI18nCliTranslator("zh-CN");
  const timedOut = await inspectDarwinServiceSchedulingCheck(makeCtx(interactivePlist, { exitCode: null, stdout: "", stderr: "", timedOut: true, spawnErrorCode: null }), zh);
  const failed = await inspectDarwinServiceSchedulingCheck(makeCtx(interactivePlist, { exitCode: 1, stdout: "", stderr: "permission denied", timedOut: false, spawnErrorCode: null }), zh);
  const missing = await inspectDarwinServiceSchedulingCheck(makeCtx("<plist><dict><key>Label</key><string>x</string></dict></plist>", { exitCode: 113, stdout: "", stderr: "not found", timedOut: false, spawnErrorCode: null }), zh);
  expect(timeouts.every((t) => t === LAUNCHCTL_TIMEOUT_MS)).toBe(true);
  expect(timedOut[0]?.status).toBe("warn");
  expect(failed[0]?.status).toBe("warn");
  expect(missing[0]?.status).toBe("warn");
  expect(missing[0]?.summary).toContain("缺少 ProcessType");
  expect(missing[0]?.summary.endsWith("。")).toBe(true);
});
