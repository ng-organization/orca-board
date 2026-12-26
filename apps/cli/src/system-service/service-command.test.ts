import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, createI18nCliTranslator } from "../shared/messages.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import { parseServiceCommandArgs } from "./service-command.ts";
import type {
  CommandExecResult,
  HealthProbeResult,
  HealthTailscaleHostSnapshot,
  ServicePlatformAdapter,
} from "./service-platform.ts";
import { appendInstallTailscaleHint, settleInstalledTailscaleHost } from "./service-types.ts";

interface FakeHealthPayload {
  readonly ok: boolean;
  readonly shuttingDown?: boolean;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly tailscaleHost?: HealthTailscaleHostSnapshot;
}

type FakeHealthSource = FakeHealthPayload | (() => FakeHealthPayload | null) | null;

interface FakeServiceHarness {
  readonly files: Map<string, { readonly content: string; readonly mode: number }>;
  readonly commands: string[];
  readonly adapter: ServicePlatformAdapter;
  setHealth(payload: FakeHealthSource): void;
}

function createFakeServiceHarness(params: {
  readonly platform: NodeJS.Platform;
  readonly entryPath?: string;
  readonly onCommand: (bin: string, args: readonly string[]) => CommandExecResult;
}): FakeServiceHarness {
  const files = new Map<string, { readonly content: string; readonly mode: number }>();
  if (params.entryPath !== undefined) {
    files.set(params.entryPath, { content: "", mode: 0o644 });
  }
  const commands: string[] = [];
  let healthSource: FakeHealthSource = null;
  let fakeNow = 1_700_000_000_000;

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
    fetchImpl() {
      const current = typeof healthSource === "function" ? healthSource() : healthSource;
      if (current === null) return Promise.reject(new Error("ECONNREFUSED"));
      return Promise.resolve(
        new Response(JSON.stringify({ contractVersion: "test-v1", ...current }), {
          status: current.ok ? 200 : 503,
          headers: { "content-type": "application/json" },
        }),
      );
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
    setHealth(next) {
      healthSource = next;
    },
  };
}

function createMemoryCliDeps(params: {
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
  return { deps, getStdout: () => stdout, getStderr: () => stderr };
}

it("validates service args, shows help, and rejects unsupported platforms", async () => {
  expect(parseServiceCommandArgs([]).ok).toBe(true);
  expect(parseServiceCommandArgs(["bogus"]).ok).toBe(false);
  expect(parseServiceCommandArgs(["install", "--timeout-ms", "50"]).ok).toBe(false);
  expect(parseServiceCommandArgs(["install", "--timeout-ms", "abc"]).ok).toBe(false);

  const harness = createFakeServiceHarness({
    platform: "linux",
    onCommand: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null }),
  });

  const helpRun = createMemoryCliDeps({ env: { ORCA_LANG: "en" }, homeDir: "/home/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["--help"], helpRun.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(helpRun.getStdout()).toContain("service");

  const svcHelp = createMemoryCliDeps({ env: { ORCA_LANG: "en" }, homeDir: "/home/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["service", "--help"], svcHelp.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(svcHelp.getStdout()).toContain("orca service <install|uninstall|status|stop|restart>");

  const winHarness = createFakeServiceHarness({
    platform: "win32",
    onCommand: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null }),
  });
  const winRun = createMemoryCliDeps({ env: { ORCA_LANG: "en" }, homeDir: "/home/alice", adapter: winHarness.adapter });
  expect(await runOrcaCli(["service", "status"], winRun.deps)).toBe(CLI_EXIT_CODES.USAGE);
  expect(winRun.getStderr()).toContain("win32");
});

it("manages Linux systemd user service install, status, restart, and uninstall", async () => {
  let active = false;
  let currentPid = 1001;
  const entry = "/opt/orca/server/index.js";
  const harness = createFakeServiceHarness({
    platform: "linux",
    entryPath: entry,
    onCommand(bin, args) {
      if (bin === "loginctl") return { exitCode: 0, stdout: "Linger=no\n", stderr: "", timedOut: false, spawnErrorCode: null };
      const sub = args[1];
      if (sub === "is-active") {
        return { exitCode: active ? 0 : 3, stdout: active ? "active\n" : "inactive\n", stderr: "", timedOut: false, spawnErrorCode: null };
      }
      if (sub === "start" || sub === "restart") {
        active = true;
        if (sub === "restart") currentPid += 1;
        harness.setHealth({ ok: true, shuttingDown: false, pid: currentPid, startedAt: "2026-12-06T10:00:00.000Z" });
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
      }
      if (sub === "disable") {
        active = false;
        harness.setHealth(null);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
      }
      if (sub === "show") {
        const stateLines = active
          ? `ActiveState=active\nSubState=running\nMainPID=${String(currentPid)}`
          : "ActiveState=inactive\nSubState=dead\nMainPID=0";
        return { exitCode: 0, stdout: `LoadState=loaded\n${stateLines}\nUnitFileState=enabled\nExecMainStatus=0\n`, stderr: "", timedOut: false, spawnErrorCode: null };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  const env = { ORCA_LANG: "en", ORCA_SERVER_ENTRY: entry, ORCA_HOME: "/tmp/orca-linux-iso" };

  const installRun = createMemoryCliDeps({ env, homeDir: "/home/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["service", "install", "--name", "orca-tmp"], installRun.deps)).toBe(CLI_EXIT_CODES.OK);
  const installed = parseJson(installRun.getStdout(), z.object({ action: z.string(), pid: z.number(), lingerEnabled: z.boolean(), hints: z.array(z.string()), serviceFile: z.string(), envFile: z.string() }));
  expect(installed).toMatchObject({ action: "install", pid: 1001, lingerEnabled: false, hints: ["loginctl enable-linger"] });
  expect(harness.files.get(installed.envFile)?.mode).toBe(0o600);
  expect(harness.files.get(installed.serviceFile)?.mode).toBe(0o644);

  const statusRun = createMemoryCliDeps({ env, homeDir: "/home/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["service", "status", "--name", "orca-tmp"], statusRun.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(statusRun.getStdout(), z.object({ installed: z.boolean(), running: z.boolean(), healthy: z.boolean(), pid: z.number() }))).toEqual({ installed: true, running: true, healthy: true, pid: 1001 });

  const restartRun = createMemoryCliDeps({ env, homeDir: "/home/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["service", "restart", "--name", "orca-tmp"], restartRun.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(restartRun.getStdout(), z.object({ action: z.string(), previousPid: z.number(), pid: z.number() }))).toEqual({ action: "restart", previousPid: 1001, pid: 1002 });

  const uninstallRun = createMemoryCliDeps({ env, homeDir: "/home/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["service", "uninstall", "--name", "orca-tmp"], uninstallRun.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(harness.files.has(installed.serviceFile)).toBe(false);
  expect(harness.files.has(installed.envFile)).toBe(false);

  const restartMissing = createMemoryCliDeps({ env, homeDir: "/home/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["service", "restart", "--name", "orca-tmp"], restartMissing.deps)).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
});

it("manages macOS launchd service lifecycle with user-domain fallback and kickstart restart", async () => {
  let loaded = false;
  let currentPid = 2001;
  const entry = "/opt/orca/server/index.js";
  const harness = createFakeServiceHarness({
    platform: "darwin",
    entryPath: entry,
    onCommand(...[, args]) {
      const sub = args[0];
      const target = args[1] ?? "";
      if (sub === "print" && target === "gui/501") return { exitCode: 113, stdout: "", stderr: "Could not find domain", timedOut: false, spawnErrorCode: null };
      if (sub === "print" && target === "user/501") return { exitCode: 0, stdout: "domain ok\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (sub === "print") return loaded ? { exitCode: 0, stdout: `\tstate = running\n\tpid = ${String(currentPid)}\n`, stderr: "", timedOut: false, spawnErrorCode: null } : { exitCode: 113, stdout: "", stderr: "not found", timedOut: false, spawnErrorCode: null };
      if (sub === "bootstrap") {
        loaded = true;
        currentPid += 1;
        harness.setHealth({ ok: true, shuttingDown: false, pid: currentPid, startedAt: "2026-12-06T10:00:00.000Z" });
      }
      if (sub === "bootout") { loaded = false; harness.setHealth(null); }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  const env = { ORCA_LANG: "en", ORCA_SERVER_ENTRY: entry, ORCA_HOME: "/tmp/orca-mac-iso" };

  const installRun = createMemoryCliDeps({ env, homeDir: "/Users/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["service", "install", "--name", "orca-mac-tmp"], installRun.deps)).toBe(CLI_EXIT_CODES.OK);
  const installed = parseJson(installRun.getStdout(), z.object({ domain: z.string(), hints: z.array(z.string()), pid: z.number(), serviceFile: z.string() }));
  expect(installed).toMatchObject({ domain: "user/501", hints: ["launchd-user-domain-fallback"], pid: 2002 });
  expect(harness.files.get(installed.serviceFile)?.mode).toBe(0o600);

  const restartRun = createMemoryCliDeps({ env, homeDir: "/Users/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["service", "restart", "--name", "orca-mac-tmp"], restartRun.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(restartRun.getStdout(), z.object({ previousPid: z.number(), pid: z.number() }))).toEqual({ previousPid: 2002, pid: 2003 });
  expect(harness.commands.some((c) => c.startsWith("launchctl bootout user/501/"))).toBe(true);
  expect(harness.commands.some((c) => c.startsWith("launchctl bootstrap user/501 "))).toBe(true);

  const uninstallRun = createMemoryCliDeps({ env, homeDir: "/Users/alice", adapter: harness.adapter });
  expect(await runOrcaCli(["service", "uninstall", "--name", "orca-mac-tmp"], uninstallRun.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(harness.files.has(installed.serviceFile)).toBe(false);
});

async function runFakeLinuxInstallWithTailscale(
  tailscaleHost: HealthTailscaleHostSnapshot,
  lang: "zh-CN" | "en",
): Promise<{ readonly exitCode: number; readonly elapsedMs: number; readonly hints: readonly string[] }> {
  let active = false;
  const entry = "/opt/orca/server/index.js";
  const harness = createFakeServiceHarness({
    platform: "linux", entryPath: entry,
    onCommand(bin, args) {
      if (bin === "loginctl") return { exitCode: 0, stdout: "Linger=no\n", stderr: "", timedOut: false, spawnErrorCode: null };
      if (args[1] === "start" || args[1] === "restart") {
        active = true;
        harness.setHealth({ ok: true, shuttingDown: false, pid: 1501, startedAt: "2026-12-16T00:00:00.000Z", tailscaleHost });
      }
      if (args[1] === "show") {
        const state = active ? "ActiveState=active\nSubState=running\nMainPID=1501" : "ActiveState=inactive\nSubState=dead\nMainPID=0";
        return { exitCode: 0, stdout: `LoadState=loaded\n${state}\nUnitFileState=enabled\nExecMainStatus=0\n`, stderr: "", timedOut: false, spawnErrorCode: null };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });
  const startMs = harness.adapter.nowMs();
  const run = createMemoryCliDeps({ env: { ORCA_LANG: lang, ORCA_SERVER_ENTRY: entry, ORCA_HOME: "/tmp/orca-linux-ts" }, homeDir: "/home/alice", adapter: harness.adapter });
  const exitCode = await runOrcaCli(["service", "install", "--name", "orca-ts-lnx", "--timeout-ms", "500"], run.deps);
  return { exitCode, elapsedMs: harness.adapter.nowMs() - startMs, hints: parseJson(run.getStdout(), z.object({ hints: z.array(z.string()) })).hints };
}

it("settles pending timeout and appends bilingual tailscale hints alongside linger on Linux service install", async () => {
  const [zh, en] = [createI18nCliTranslator("zh-CN"), createI18nCliTranslator("en")];
  const [zhPending, enPending] = await Promise.all([runFakeLinuxInstallWithTailscale({ status: "pending" }, "zh-CN"), runFakeLinuxInstallWithTailscale({ status: "pending" }, "en")]);
  expect([zhPending.exitCode, enPending.exitCode, zhPending.elapsedMs, enPending.elapsedMs]).toEqual([CLI_EXIT_CODES.OK, CLI_EXIT_CODES.OK, 500, 500]);
  expect(zhPending.hints).toEqual(["loginctl enable-linger", zh(CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_UNAVAILABLE)]);
  expect(enPending.hints).toEqual(["loginctl enable-linger", en(CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_UNAVAILABLE)]);

  for (const reason of ["command_failed", "exec_error"] as const) {
    const [zhErr, enErr] = await Promise.all([runFakeLinuxInstallWithTailscale({ status: "unavailable", reason }, "zh-CN"), runFakeLinuxInstallWithTailscale({ status: "unavailable", reason }, "en")]);
    expect(zhErr.hints).toEqual(["loginctl enable-linger", zh(CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_UNAVAILABLE)]);
    expect(enErr.hints).toEqual(["loginctl enable-linger", en(CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_UNAVAILABLE)]);
  }
  const [zhMissing, enMissing, readyRes] = await Promise.all([
    runFakeLinuxInstallWithTailscale({ status: "unavailable", reason: "not_installed" }, "zh-CN"),
    runFakeLinuxInstallWithTailscale({ status: "unavailable", reason: "not_installed" }, "en"),
    runFakeLinuxInstallWithTailscale({ status: "ready" }, "en"),
  ]);
  expect(zhMissing.hints).toEqual(["loginctl enable-linger", zh(CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_NOT_INSTALLED)]);
  expect(enMissing.hints).toEqual(["loginctl enable-linger", en(CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_NOT_INSTALLED)]);
  expect(readyRes.hints).toEqual(["loginctl enable-linger"]);
});

it("exits settleInstalledTailscaleHost early without misreporting ready when health turns unhealthy or pid changes", async () => {
  const en = createI18nCliTranslator("en");
  const baseUrl = `${["http", "://"].join("")}127.0.0.1:49821`;
  const initialHealth: HealthProbeResult = {
    reachable: true, ok: true, shuttingDown: false, pid: 1501,
    startedAt: "2026-12-16T00:00:00.000Z", contractVersion: "test-v1", tailscaleHost: { status: "pending" }, error: null,
  };
  for (const nextPayload of [{ ok: false, pid: 1501, tailscaleHost: { status: "ready" } }, { ok: true, shuttingDown: true, pid: 1501, tailscaleHost: { status: "ready" } }, { ok: true, pid: 9999, tailscaleHost: { status: "ready" } }, null] as const) {
    const harness = createFakeServiceHarness({ platform: "linux", onCommand: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null }) });
    harness.setHealth(nextPayload);
    const t0 = harness.adapter.nowMs();
    const settled = await settleInstalledTailscaleHost({ baseUrl, adapter: harness.adapter, initialHealth, deadlineMs: t0 + 2_500 });
    expect([harness.adapter.nowMs() - t0, settled.pid]).toEqual([100, 1501]);
    expect(settled.tailscaleHost).toEqual({ status: "pending" });
    expect(appendInstallTailscaleHint([], settled.tailscaleHost, en)).toEqual([en(CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_UNAVAILABLE)]);
  }
});

it("handles idempotent stop on uninstalled services and Linux stop timeout", async () => {
  const stopSchema = z.object({ action: z.literal("stop"), installed: z.boolean(), running: z.boolean(), previousPid: z.number().nullable(), hints: z.array(z.string()) });
  const ok = (stdout: string): CommandExecResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, spawnErrorCode: null });
  const lnx = createFakeServiceHarness({ platform: "linux", onCommand: (...[, args]) => ok(args[1] === "show" ? "LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\nUnitFileState=disabled\nExecMainStatus=0\n" : "") });
  const missing = createMemoryCliDeps({ env: { ORCA_LANG: "en", ORCA_HOME: "/tmp/orca-stop-lnx" }, homeDir: "/home/alice", adapter: lnx.adapter });
  expect(await runOrcaCli(["service", "stop", "--name", "orca-stop-edge"], missing.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(missing.getStdout(), stopSchema)).toMatchObject({ action: "stop", installed: false, running: false, previousPid: null, hints: ["not-installed"] });

  const stuck = createFakeServiceHarness({ platform: "linux", onCommand: (...[, args]) => ok(args[1] === "show" ? "LoadState=loaded\nActiveState=deactivating\nSubState=stop-sigterm\nMainPID=7777\nUnitFileState=enabled\nExecMainStatus=0\n" : "") });
  const timeout = createMemoryCliDeps({ env: { ORCA_LANG: "en", ORCA_HOME: "/tmp/orca-stop-lnx" }, homeDir: "/home/alice", adapter: stuck.adapter });
  expect(await runOrcaCli(["service", "stop", "--name", "orca-stop-edge"], timeout.deps)).toBe(CLI_EXIT_CODES.BACKEND_ERROR);
  expect(timeout.getStderr()).toContain("did not finish stopping");

  const mac = createFakeServiceHarness({ platform: "darwin", onCommand: (...[, args]) => (args[0] === "print" && args[1] === "gui/501" ? ok("domain ok\n") : { ...ok(""), exitCode: 113, stderr: "Could not find service" }) });
  const macMissing = createMemoryCliDeps({ env: { ORCA_LANG: "en", ORCA_HOME: "/tmp/orca-stop-mac" }, homeDir: "/Users/alice", adapter: mac.adapter });
  expect(await runOrcaCli(["service", "stop", "--name", "orca-stop-edge"], macMissing.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(macMissing.getStdout(), stopSchema)).toMatchObject({ action: "stop", installed: false, running: false, previousPid: null, hints: ["not-installed"] });
});

it("keeps default service ready timeout below systemd's 90s default while covering slow starts", () => {
  const parsed = parseServiceCommandArgs(["install"]);
  const timeoutMs = parsed.ok && !parsed.help ? parsed.timeoutMs : -1;
  expect(timeoutMs).toBeGreaterThanOrEqual(30_000);
  expect(timeoutMs).toBeLessThan(90_000);
});
