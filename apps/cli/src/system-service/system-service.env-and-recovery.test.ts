import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import type { CommandExecResult, ServicePlatformAdapter } from "./service-platform.ts";

function createTestHarness(params: {
  readonly entryPath?: string;
  readonly onCommand: (bin: string, args: readonly string[]) => CommandExecResult;
}) {
  const files = new Map<string, { readonly content: string; readonly mode: number }>();
  if (params.entryPath !== undefined) files.set(params.entryPath, { content: "", mode: 0o644 });
  const commands: string[] = [];
  let fakeNow = 1_700_000_000_000;
  let healthHandler: (url: string) => Promise<Response> = () => Promise.reject(new Error("ECONNREFUSED"));

  const adapter: ServicePlatformAdapter = {
    platform: "linux",
    execPath: "/usr/bin/node",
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
    adapter,
    setHealthHandler(fn: (url: string) => Promise<Response>) {
      healthHandler = fn;
    },
  };
}

function runCli(params: {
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

it("calls reset-failed before start/restart so recovering from systemd StartLimitBurst succeeds", async () => {
  const entry = "/opt/orca/server/index.js";
  let failedLimitHit = true;
  let active = false;
  let pid = 7100;
  const harness = createTestHarness({
    entryPath: entry,
    onCommand(bin, args) {
      if (bin === "loginctl") return { exitCode: 0, stdout: "Linger=yes\n", stderr: "", timedOut: false, spawnErrorCode: null };
      const sub = args[1];
      if (sub === "reset-failed") { failedLimitHit = false; return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null }; }
      if (sub === "start" || sub === "restart") {
        if (failedLimitHit) return { exitCode: 1, stdout: "", stderr: "Start request repeated too quickly.", timedOut: false, spawnErrorCode: null };
        active = true;
        pid += 1;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
      }
      if (sub === "show") {
        const state = active ? `ActiveState=active\nSubState=running\nMainPID=${String(pid)}` : "ActiveState=failed\nSubState=failed\nMainPID=0";
        return { exitCode: 0, stdout: `LoadState=loaded\n${state}\nUnitFileState=enabled\nExecMainStatus=1\n`, stderr: "", timedOut: false, spawnErrorCode: null };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  harness.setHealthHandler(() =>
    active
      ? Promise.resolve(new Response(JSON.stringify({ ok: true, shuttingDown: false, pid, contractVersion: "v1" }), { status: 200 }))
      : Promise.reject(new Error("ECONNREFUSED")),
  );

  const env = { ORCA_LANG: "en", ORCA_SERVER_ENTRY: entry, ORCA_HOME: "/tmp/orca-burst-recover" };
  const installRes = await runCli({
    argv: ["service", "install", "--name", "burst-svc", "--timeout-ms", "500"],
    env,
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(installRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(harness.commands.indexOf("systemctl --user reset-failed burst-svc.service")).toBeGreaterThanOrEqual(0);
  expect(harness.commands.indexOf("systemctl --user start burst-svc.service")).toBeGreaterThan(
    harness.commands.indexOf("systemctl --user reset-failed burst-svc.service"),
  );

  failedLimitHit = true;
  harness.commands.length = 0;
  const restartRes = await runCli({
    argv: ["service", "restart", "--name", "burst-svc", "--timeout-ms", "500"],
    env,
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(restartRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(harness.commands.indexOf("systemctl --user reset-failed burst-svc.service")).toBeGreaterThanOrEqual(0);
  expect(harness.commands.indexOf("systemctl --user restart burst-svc.service")).toBeGreaterThan(
    harness.commands.indexOf("systemctl --user reset-failed burst-svc.service"),
  );
});

it("reads [Service] Environment= overrides and uses installed logDir on not_ready", async () => {
  const unitPath = "/home/alice/.config/systemd/user/edited-env.service";
  const oldEnvPath = "/tmp/old-iso/state/edited-env.env";
  let pid = 8100;
  const harness = createTestHarness({
    onCommand(bin, args) {
      if (bin === "loginctl") return { exitCode: 0, stdout: "Linger=yes\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (args[1] === "restart") pid += 1;
      if (args[1] === "show") {
        return { exitCode: 0, stdout: `LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=${String(pid)}\nExecMainStatus=0\n`, stderr: "", timedOut: false, spawnErrorCode: null };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  // .env has ORCA_HOME (no ORCA_PORT), while manual Environment= sets ORCA_PORT=49222 and ORCA_LOG_DIR.
  // Also verifies systemd.exec(5) precedence: keys in EnvironmentFile= override Environment=.
  harness.files.set(oldEnvPath, { content: 'HOME="/home/alice"\nORCA_HOME="/tmp/old-iso"\n', mode: 0o600 });
  harness.files.set(unitPath, {
    content: [
      "[Unit]",
      "Description=test",
      "[Service]",
      `EnvironmentFile=${oldEnvPath}`,
      'Environment=ORCA_PORT=49222 "ORCA_LOG_DIR=/tmp/custom-logs"',
      'ExecStart="/usr/bin/node" "/opt/server.js"',
    ].join("\n"),
    mode: 0o644,
  });
  harness.setHealthHandler((url) =>
    url.includes(":49222/health")
      ? Promise.resolve(new Response(JSON.stringify({ ok: true, shuttingDown: false, pid, contractVersion: "v1" }), { status: 200 }))
      : Promise.reject(new Error("ECONNREFUSED")),
  );

  const restartOk = await runCli({
    argv: ["service", "restart", "--name", "edited-env", "--timeout-ms", "500"],
    env: { ORCA_LANG: "en" },
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(restartOk.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(restartOk.stdout, z.object({ port: z.number(), logDir: z.string() }))).toEqual({
    port: 49222,
    logDir: "/tmp/custom-logs",
  });

  harness.setHealthHandler(() => Promise.reject(new Error("ECONNREFUSED")));
  const restartFail = await runCli({
    argv: ["service", "restart", "--name", "edited-env", "--timeout-ms", "500"],
    env: { ORCA_LANG: "en" },
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(restartFail.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
  expect(parseJson(restartFail.stderr, z.object({ error: z.object({ params: z.object({ logDir: z.string() }) }) })).error.params.logDir).toBe(
    "/tmp/custom-logs",
  );
});

it("gives EnvironmentFile= precedence over Environment= for overlapping keys while keeping non-overlapping Environment= keys", async () => {
  const unitPath = "/home/alice/.config/systemd/user/overlap-env.service";
  const envFilePath = "/tmp/old-iso/state/overlap-env.env";
  const harness = createTestHarness({
    onCommand(bin, args) {
      if (bin === "loginctl") return { exitCode: 0, stdout: "Linger=yes\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (args[1] === "show") {
        return { exitCode: 0, stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=8150\nExecMainStatus=0\n", stderr: "", timedOut: false, spawnErrorCode: null };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  harness.files.set(envFilePath, { content: 'ORCA_PORT="49223"\n', mode: 0o600 });
  harness.files.set(unitPath, {
    content: [
      "[Unit]",
      "Description=test",
      "[Service]",
      'Environment=ORCA_PORT=49222 "ORCA_LOG_DIR=/tmp/custom-logs"',
      `EnvironmentFile=${envFilePath}`,
      'ExecStart="/usr/bin/node" "/opt/server.js"',
    ].join("\n"),
    mode: 0o644,
  });
  harness.setHealthHandler((url) =>
    url.includes(":49223/health")
      ? Promise.resolve(new Response(JSON.stringify({ ok: true, shuttingDown: false, pid: 8150, contractVersion: "v1" }), { status: 200 }))
      : Promise.reject(new Error("ECONNREFUSED")),
  );

  const statusRes = await runCli({
    argv: ["service", "status", "--name", "overlap-env"],
    env: { ORCA_LANG: "en" },
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(statusRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(statusRes.stdout, z.object({ port: z.number(), logDir: z.string(), healthy: z.boolean() }))).toEqual({
    port: 49223,
    logDir: "/tmp/custom-logs",
    healthy: true,
  });
});

it("does not fall back to stale .env when EnvironmentFile= was removed from unit", async () => {
  const unitPath = "/home/alice/.config/systemd/user/no-envfile.service";
  const staleEnvPath = "/home/alice/.local/state/orca-board/no-envfile.env";
  const harness = createTestHarness({
    onCommand(bin, args) {
      if (bin === "loginctl") return { exitCode: 0, stdout: "Linger=yes\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (args[1] === "show") {
        return { exitCode: 0, stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=8200\nExecMainStatus=0\n", stderr: "", timedOut: false, spawnErrorCode: null };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  harness.files.set(staleEnvPath, { content: 'ORCA_PORT="49111"\n', mode: 0o600 });
  harness.files.set(unitPath, {
    content: '[Service]\nEnvironment=ORCA_PORT=49333\nExecStart="/usr/bin/node" "/opt/server.js"\n',
    mode: 0o644,
  });
  harness.setHealthHandler((url) =>
    url.includes(":49333/health")
      ? Promise.resolve(new Response(JSON.stringify({ ok: true, shuttingDown: false, pid: 8200, contractVersion: "v1" }), { status: 200 }))
      : Promise.reject(new Error("ECONNREFUSED")),
  );
  const statusNoEnvFile = await runCli({
    argv: ["service", "status", "--name", "no-envfile"],
    env: { ORCA_LANG: "en" },
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(statusNoEnvFile.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(statusNoEnvFile.stdout, z.object({ envFile: z.string().nullable(), port: z.number(), healthy: z.boolean() }))).toEqual({
    envFile: null,
    port: 49333,
    healthy: true,
  });
});

it("resolves non-isolated installed service using its own HOME/XDG instead of caller shell ORCA_HOME", async () => {
  const unitPath = "/home/alice/.config/systemd/user/default-svc.service";
  const envPath = "/home/alice/.local/state/orca-board/default-svc.env";
  const harness = createTestHarness({
    onCommand(bin, args) {
      if (bin === "loginctl") return { exitCode: 0, stdout: "Linger=yes\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (args[1] === "show") {
        return { exitCode: 0, stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=9100\nExecMainStatus=0\n", stderr: "", timedOut: false, spawnErrorCode: null };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  harness.files.set(envPath, { content: 'HOME="/home/alice"\nORCA_SERVICE_MODE="1"\nPATH="/usr/bin"\n', mode: 0o600 });
  harness.files.set(unitPath, {
    content: `[Service]\nEnvironmentFile=${envPath}\nExecStart="/usr/bin/node" "/opt/server.js"\n`,
    mode: 0o644,
  });
  harness.setHealthHandler((url) => {
    if (url.includes(":47821/health")) {
      return Promise.resolve(new Response(JSON.stringify({ ok: true, shuttingDown: false, pid: 9100, contractVersion: "v1" }), { status: 200 }));
    }
    // Caller's isolated instance on another port has a different PID 9999.
    return Promise.resolve(new Response(JSON.stringify({ ok: true, shuttingDown: false, pid: 9999, contractVersion: "v1" }), { status: 200 }));
  });

  // Caller's shell has ORCA_HOME set to a completely different isolated home!
  const statusRes = await runCli({
    argv: ["service", "status", "--name", "default-svc"],
    env: { ORCA_LANG: "en", ORCA_HOME: "/tmp/other-isolated-home" },
    homeDir: "/home/alice",
    adapter: harness.adapter,
  });
  expect(statusRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(
    parseJson(statusRes.stdout, z.object({ port: z.number(), healthy: z.boolean(), pid: z.number(), logDir: z.string() })),
  ).toEqual({
    port: 47821,
    healthy: true,
    pid: 9100,
    logDir: "/home/alice/.local/state/orca-board/logs",
  });
});
