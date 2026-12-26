import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import { probeServerHealth, type CommandExecResult, type ServicePlatformAdapter } from "./service-platform.ts";
import { buildServiceEnvironment } from "./service-spec.ts";

interface RegressionHarness {
  readonly files: Map<string, { readonly content: string; readonly mode: number }>;
  readonly commands: string[];
  readonly probedUrls: string[];
  readonly adapter: ServicePlatformAdapter;
  setHealthHandler(fn: (url: string) => Promise<Response>): void;
}

function createRegressionHarness(params: {
  readonly platform: NodeJS.Platform;
  readonly entryPath?: string;
  readonly onCommand: (bin: string, args: readonly string[]) => CommandExecResult;
}): RegressionHarness {
  const files = new Map<string, { readonly content: string; readonly mode: number }>();
  if (params.entryPath !== undefined) files.set(params.entryPath, { content: "", mode: 0o644 });
  const commands: string[] = [];
  const probedUrls: string[] = [];
  let fakeNow = 1_700_000_000_000;
  let healthHandler: (url: string) => Promise<Response> = () => Promise.reject(new Error("ECONNREFUSED"));

  const adapter: ServicePlatformAdapter = {
    platform: params.platform,
    execPath: params.platform === "darwin" ? "/opt/homebrew/bin/node" : "/usr/bin/node",
    getUid: () => 501,
    runCommand(bin, args) {
      commands.push(`${bin} ${args.join(" ")}`);
      return Promise.resolve(params.onCommand(bin, args));
    },
    writeFileAtomic(filePath, content, mode) {
      files.set(filePath, { content, mode });
      return Promise.resolve();
    },
    readFileIfExists(filePath) {
      return Promise.resolve(files.get(filePath)?.content ?? null);
    },
    removeFileIfExists(filePath) {
      return Promise.resolve(files.delete(filePath));
    },
    fileExists(filePath) {
      return Promise.resolve(files.has(filePath));
    },
    fetchImpl(req) {
      probedUrls.push(req.url);
      return healthHandler(req.url);
    },
    sleep(ms) {
      fakeNow += ms;
      return Promise.resolve();
    },
    nowMs: () => fakeNow,
  };
  return {
    files,
    commands,
    probedUrls,
    adapter,
    setHealthHandler(fn) {
      healthHandler = fn;
    },
  };
}

function runCliWithAdapter(params: {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly adapter: ServicePlatformAdapter;
}) {
  let stdout = "";
  let stderr = "";
  const deps = createDefaultCliDeps({
    env: params.env,
    homeDir: params.homeDir,
    realHomeDir: params.homeDir,
    writeStdout: (t) => { stdout += t; },
    writeStderr: (t) => { stderr += t; },
    readFileOutcome: () => Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
    serviceAdapter: params.adapter,
  });
  return runOrcaCli(params.argv, deps).then((exitCode) => ({ exitCode, stdout, stderr }));
}

it("rejects install/restart and marks status unhealthy when port is held by another process or PID does not advance", async () => {
  const entry = "/opt/orca/server/index.js";
  const harness = createRegressionHarness({
    platform: "linux",
    entryPath: entry,
    onCommand(bin, args) {
      if (bin === "loginctl") return { exitCode: 0, stdout: "Linger=yes\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (args[1] === "is-active") return { exitCode: 3, stdout: "inactive\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (args[1] === "show") {
        return { exitCode: 0, stdout: "LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nUnitFileState=enabled\nMainPID=0\nExecMainStatus=1\n", stderr: "", timedOut: false, spawnErrorCode: null };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  harness.setHealthHandler(() =>
    Promise.resolve(new Response(JSON.stringify({ ok: true, shuttingDown: false, pid: 9999, contractVersion: "v1" }), { status: 200 })),
  );

  const env = { ORCA_LANG: "en", ORCA_SERVER_ENTRY: entry, ORCA_HOME: "/tmp/orca-port-conflict" };
  const installRes = await runCliWithAdapter({
    argv: ["service", "install", "--name", "orca-conflict", "--timeout-ms", "500"],
    env,
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(installRes.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);

  const statusRes = await runCliWithAdapter({
    argv: ["service", "status", "--name", "orca-conflict"],
    env,
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(statusRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(statusRes.stdout, z.object({ running: z.boolean(), healthy: z.boolean(), pid: z.number().nullable() }))).toEqual({
    running: false,
    healthy: false,
    pid: null,
  });

  const restartRes = await runCliWithAdapter({
    argv: ["service", "restart", "--name", "orca-conflict", "--timeout-ms", "500"],
    env,
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(restartRes.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
});

function createStatefulLinuxHarness(entry: string, targetPort: number) {
  let pid = 4100;
  let active = false;
  const harness = createRegressionHarness({
    platform: "linux",
    entryPath: entry,
    onCommand(bin, args) {
      if (bin === "loginctl") return { exitCode: 0, stdout: "Linger=yes\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (args[1] === "is-active") return { exitCode: active ? 0 : 3, stdout: active ? "active\n" : "inactive\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (args[1] === "start" || args[1] === "restart") { active = true; if (args[1] === "restart") pid += 1; }
      if (args[1] === "disable") active = false;
      if (args[1] === "show") {
        const line = active ? `ActiveState=active\nSubState=running\nMainPID=${String(pid)}` : "ActiveState=inactive\nSubState=dead\nMainPID=0";
        return { exitCode: 0, stdout: `LoadState=loaded\n${line}\nUnitFileState=enabled\nExecMainStatus=0\n`, stderr: "", timedOut: false, spawnErrorCode: null };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  harness.setHealthHandler((url) => {
    if (!active || !url.includes(`:${String(targetPort)}/health`)) return Promise.reject(new Error("ECONNREFUSED"));
    return Promise.resolve(new Response(JSON.stringify({ ok: true, shuttingDown: false, pid, contractVersion: "v1" }), { status: 200 }));
  });
  return harness;
}

it("reloads edited unit on restart, reuses installed --port/--orca-home on status/restart, and cleans recorded .env on uninstall", async () => {
  const entry = "/opt/orca/server/index.js";
  const harness = createStatefulLinuxHarness(entry, 49555);

  const installRes = await runCliWithAdapter({
    argv: ["service", "install", "--name", "custom-svc", "--orca-home", "/tmp/iso-custom", "--port", "49555", "--timeout-ms", "500"],
    env: { ORCA_LANG: "en", ORCA_SERVER_ENTRY: entry },
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(installRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(harness.files.has("/tmp/iso-custom/state/custom-svc.env")).toBe(true);

  const statusRes = await runCliWithAdapter({
    argv: ["service", "status", "--name", "custom-svc"],
    env: { ORCA_LANG: "en" },
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(statusRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(statusRes.stdout, z.object({ port: z.number(), healthy: z.boolean(), pid: z.number() }))).toEqual({
    port: 49555,
    healthy: true,
    pid: 4100,
  });

  harness.commands.length = 0;
  const restartRes = await runCliWithAdapter({
    argv: ["service", "restart", "--name", "custom-svc", "--timeout-ms", "500"],
    env: { ORCA_LANG: "en" },
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(restartRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  const reloadIdx = harness.commands.indexOf("systemctl --user daemon-reload");
  const restartIdx = harness.commands.indexOf("systemctl --user restart custom-svc.service");
  expect(reloadIdx).toBeGreaterThanOrEqual(0);
  expect(restartIdx).toBeGreaterThan(reloadIdx);

  const uninstallRes = await runCliWithAdapter({
    argv: ["service", "uninstall", "--name", "custom-svc"],
    env: { ORCA_LANG: "en" },
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(uninstallRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(harness.files.has("/tmp/iso-custom/state/custom-svc.env")).toBe(false);
});

it("treats empty or whitespace-only ORCA_HOME as unset and trims padded ORCA_HOME", () => {
  const emptyEnv = buildServiceEnvironment({
    platform: "linux",
    homeDir: "/home/alice",
    nodePath: "/usr/bin/node",
    orcaHome: "   ",
    env: { HOME: "/home/alice", ORCA_HOME: "" },
  });
  expect(emptyEnv["ORCA_HOME"]).toBeUndefined();

  const paddedEnv = buildServiceEnvironment({
    platform: "linux",
    homeDir: "/home/alice",
    nodePath: "/usr/bin/node",
    orcaHome: "  /tmp/orca-padded  ",
    env: { HOME: "/home/alice" },
  });
  expect(paddedEnv["ORCA_HOME"]).toBe("/tmp/orca-padded");
});

it("distinguishes reachable non-JSON HTTP responses from unreachable endpoints in probeServerHealth", async () => {
  const res = await probeServerHealth("http://127.0.0.1:49999", () =>
    Promise.resolve(new Response("<html>not orca</html>", { status: 200 })),
  );
  expect(res.reachable).toBe(true);
  expect(res.ok).toBe(false);
  expect(res.error).toBeTruthy();
});

it("handles macOS plist port persistence, edited plist reload, and stale-PID timeout failure", async () => {
  const entry = "/opt/orca/server/index.js";
  let loaded = false;
  let pid = 6100;
  let advancePidOnBootstrap = true;
  const harness = createRegressionHarness({
    platform: "darwin",
    entryPath: entry,
    onCommand(...[, args]) {
      const [sub, target] = args;
      if (sub === "print" && target === "gui/501") return { exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (sub === "print") {
        return loaded
          ? { exitCode: 0, stdout: `\tstate = running\n\tpid = ${String(pid)}\n`, stderr: "", timedOut: false, spawnErrorCode: null }
          : { exitCode: 113, stdout: "", stderr: "not found", timedOut: false, spawnErrorCode: null };
      }
      if (sub === "bootout") { loaded = false; return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null }; }
      if (sub === "bootstrap") { loaded = true; if (advancePidOnBootstrap) pid += 1; return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null }; }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  harness.setHealthHandler((url) => {
    if (!loaded || !url.includes(":49666/health")) return Promise.reject(new Error("ECONNREFUSED"));
    return Promise.resolve(new Response(JSON.stringify({ ok: true, shuttingDown: false, pid, contractVersion: "v1" }), { status: 200 }));
  });

  const installRes = await runCliWithAdapter({
    argv: ["service", "install", "--name", "mac-port-svc", "--port", "49666", "--timeout-ms", "500"],
    env: { ORCA_LANG: "en", ORCA_SERVER_ENTRY: entry, ORCA_HOME: "" },
    homeDir: "/Users/alice",
    adapter: harness.adapter,
  });
  expect(installRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  const plistText = harness.files.get("/Users/alice/Library/LaunchAgents/io.orca-board.mac-port-svc.plist")?.content ?? "";
  expect(plistText).not.toContain("<key>ORCA_HOME</key>");

  const statusRes = await runCliWithAdapter({
    argv: ["service", "status", "--name", "mac-port-svc"],
    env: { ORCA_LANG: "en" },
    homeDir: "/Users/alice",
    adapter: harness.adapter,
  });
  expect(statusRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(statusRes.stdout, z.object({ port: z.number(), healthy: z.boolean(), pid: z.number() }))).toEqual({
    port: 49666,
    healthy: true,
    pid: 6101,
  });

  advancePidOnBootstrap = false;
  const staleRestart = await runCliWithAdapter({
    argv: ["service", "restart", "--name", "mac-port-svc", "--timeout-ms", "500"],
    env: { ORCA_LANG: "en" },
    homeDir: "/Users/alice",
    adapter: harness.adapter,
  });
  expect(staleRestart.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
});
