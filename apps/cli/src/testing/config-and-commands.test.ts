import { ORPCError } from "@orpc/client";
import { ERROR_CODES, parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { normalizeTransportError } from "../shared/client.ts";
import {
  DEFAULT_API_PREFIX,
  DEFAULT_PORT,
  LOOPBACK_HOST,
  deriveIsolatedPort,
  resolveCliConfig,
  resolveCliPaths,
} from "../config/config.ts";
import { CLI_EXIT_CODES, mapErrorCodeToExitCode } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS } from "../shared/messages.ts";
import { buildBoardOpenUrl, resolveBrowserCommand } from "../pairing/open-command.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import { executeServeCommand, type ServerLaunchSpec } from "../system-service/serve-command.ts";

const ErrSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    aiHintText: z.string(),
    detailKey: z.string().optional(),
    detail: z.string().optional(),
  }),
});

it("maps every contract ErrorCode to a coarse exit code category", () => {
  const mapped = ERROR_CODES.map((code) => [code, mapErrorCodeToExitCode(code)]);
  expect(mapped).toEqual([
    ["UNAUTHORIZED", CLI_EXIT_CODES.AUTH],
    ["FORBIDDEN", CLI_EXIT_CODES.AUTH],
    ["CONTRACT_VERSION_MISMATCH", CLI_EXIT_CODES.VERSION_MISMATCH],
    ["INVALID_INPUT", CLI_EXIT_CODES.USAGE],
    ["AGENT_NOT_FOUND", CLI_EXIT_CODES.ERROR],
    ["INVALID_ONE_TIME_CODE", CLI_EXIT_CODES.AUTH],
    ["BACKEND_UNAVAILABLE", CLI_EXIT_CODES.BACKEND_UNAVAILABLE],
    ["INTERNAL_ERROR", CLI_EXIT_CODES.BACKEND_ERROR],
  ]);
});

it("isolates paths and derives server-aligned deterministic ports when ORCA_HOME is set, ignoring relative XDG paths", async () => {
  const pathsA = resolveCliPaths({ ORCA_HOME: "/tmp/orca-home-a" }, "/tmp/home");
  expect(pathsA.isolated).toBe(true);
  expect(pathsA.ownerTokenPath).toBe("/tmp/orca-home-a/config/owner-credential.json");
  expect(pathsA.configFilePath).toBe("/tmp/orca-home-a/config/config.toml");

  const relXdg = resolveCliPaths({ XDG_CONFIG_HOME: "relative/xdg" }, "/tmp/home");
  expect(relXdg.configDir).toBe("/tmp/home/.config/orca-board");

  const portA = deriveIsolatedPort("/tmp/orca-home-a");
  const portB = deriveIsolatedPort("/tmp/orca-home-b");
  expect(portA).toBeGreaterThanOrEqual(15000);
  expect(portA).toBeLessThan(30000);
  expect(portA).not.toBe(DEFAULT_PORT);
  expect(portA).not.toBe(portB);

  const resolved = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-home-a" },
    homeDir: "/tmp/home",
    readFileOutcome: () =>
      Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
  });
  expect(resolved.ok).toBe(true);
  expect(resolved.ok ? resolved.config.host : "").toBe(LOOPBACK_HOST);
  expect(resolved.ok ? resolved.config.port : -1).toBe(portA);
  expect(resolved.ok ? resolved.config.apiPrefix : "").toBe(DEFAULT_API_PREFIX);
});

it("layers defaults.toml -> config.toml -> env ORCA_PORT and reports exact TOML line numbers on invalid config", async () => {
  const valid = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-cfg", ORCA_PORT: "49123" },
    homeDir: "/tmp/home",
    readFileOutcome: () =>
      Promise.resolve({
        ok: true,
        text: '[server]\nhost = "127.0.0.1"\nport = 49000\n\n[herdr]\nbin = "hc"\n',
      }),
  });
  expect(valid.ok).toBe(true);
  expect(valid.ok ? valid.config.port : -1).toBe(49123);

  const syntaxErr = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-cfg" },
    homeDir: "/tmp/home",
    readFileOutcome: () =>
      Promise.resolve({ ok: true, text: "[server]\nport = [unclosed\n" }),
  });
  expect(syntaxErr.ok).toBe(false);
  expect(!syntaxErr.ok ? syntaxErr.failure.exitCode : -1).toBe(CLI_EXIT_CODES.USAGE);
  expect(!syntaxErr.ok ? syntaxErr.failure.envelope.error.params["line"] : -1).toBe(2);

  const nonLoopback = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-cfg" },
    homeDir: "/tmp/home",
    readFileOutcome: () =>
      Promise.resolve({ ok: true, text: '[server]\n# bad host\nhost = "0.0.0.0"\n' }),
  });
  expect(nonLoopback.ok).toBe(false);
  expect(!nonLoopback.ok ? nonLoopback.failure.envelope.error.params["line"] : -1).toBe(3);
  expect(!nonLoopback.ok ? nonLoopback.failure.envelope.error.detail : "").toContain(
    "127.0.0.1",
  );
});

it("normalizes connection-refused errors with startCommand=orca serve and structured oRPC errors", () => {
  const connErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    }),
  });
  const down = normalizeTransportError(connErr, "http://127.0.0.1:47821/api");
  expect(down.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
  expect(down.envelope.error.code).toBe("BACKEND_UNAVAILABLE");
  expect(down.envelope.error.detailKey).toBe(CLI_DETAIL_I18N_KEYS.BACKEND_NOT_RUNNING);
  expect(down.envelope.error.params["startCommand"]).toBe("orca serve");

  const mismatch = normalizeTransportError(
    new ORPCError("CONTRACT_VERSION_MISMATCH", {
      defined: true,
      status: 426,
      data: {
        params: { clientVersion: "v1-a", serverVersion: "v1-b" },
        retryable: false,
        aiHint: "restart_cli",
      },
    }),
    "http://127.0.0.1:47821/api",
  );
  expect(mismatch.exitCode).toBe(CLI_EXIT_CODES.VERSION_MISMATCH);
  expect(mismatch.envelope.error.aiHint).toBe("restart_cli");
});

it("formats board open URL with #code fragment and resolves platform browser commands", () => {
  const url = buildBoardOpenUrl("http://127.0.0.1:47821/", "abc_123");
  expect(url).toBe("http://127.0.0.1:47821/#code=abc_123");
  expect(resolveBrowserCommand("darwin", url)).toEqual({ command: "open", args: [url] });
  expect(resolveBrowserCommand("linux", url)).toEqual({ command: "xdg-open", args: [url] });
  expect(resolveBrowserCommand("win32", url)).toEqual({
    command: "cmd",
    args: ["/c", "start", "", url],
  });
});

it("removes --host and launches server on 127.0.0.1 with or without HC_TERMINAL_ID", async () => {
  const cfg = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-serve-test" },
    homeDir: "/tmp/home",
    readFileOutcome: () =>
      Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
  });
  expect(cfg.ok).toBe(true);
  if (!cfg.ok) {
    return;
  }

  const launches: ServerLaunchSpec[] = [];
  const inTerminal = await executeServeCommand({
    env: {
      HC_TERMINAL_ID: "t9",
      ORCA_HOME: "/tmp/orca-serve-test",
      ORCA_SERVER_ENTRY: "/tmp/fake-server.js",
      ORCA_TAILSCALE_BIN: "/custom/bin/tailscale",
      ORCA_TAILSCALE_APP_BIN: "/custom/app/tailscale",
    },
    config: cfg.config,
    fileExists: () => Promise.resolve(true),
    launchServer: (spec) => {
      launches.push(spec);
      return Promise.resolve(0);
    },
  });
  expect(inTerminal).toEqual({ ok: true, exitCode: CLI_EXIT_CODES.OK });
  expect(launches).toHaveLength(1);
  expect(launches[0]?.env["HC_TERMINAL_ID"]).toBeUndefined();
  expect(launches[0]?.env["ORCA_TAILSCALE_BIN"]).toBe("/custom/bin/tailscale");
  expect(launches[0]?.env["ORCA_TAILSCALE_APP_BIN"]).toBe("/custom/app/tailscale");

  const outsideTerminal = await executeServeCommand({
    env: { ORCA_HOME: "/tmp/orca-serve-test", ORCA_SERVER_ENTRY: "/tmp/fake-server.js" },
    config: cfg.config,
    fileExists: () => Promise.resolve(true),
    launchServer: (spec) => {
      launches.push(spec);
      return Promise.resolve(0);
    },
  });
  expect(outsideTerminal).toEqual({ ok: true, exitCode: CLI_EXIT_CODES.OK });
  expect(launches[1]?.host).toBe("127.0.0.1");
  expect(launches[1]?.env["ORCA_PORT"]).toBe(String(cfg.config.port));
  expect(launches[1]?.env["ORCA_TAILSCALE_APP_BIN"]).toBeUndefined();
});

it("resolves tailscaleBin with ORCA_TAILSCALE_BIN overriding config.toml [tailscale].bin", async () => {
  const tomlWithTailscaleBin = '[tailscale]\nbin = "/opt/toml/bin/tailscale"\n';
  const fromToml = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-ts-bin-cfg" },
    homeDir: "/tmp/home",
    readFileOutcome: () => Promise.resolve({ ok: true, text: tomlWithTailscaleBin }),
  });
  expect(fromToml.ok).toBe(true);
  expect(fromToml.ok ? fromToml.config.tailscaleBin : "").toBe("/opt/toml/bin/tailscale");

  const blankEnv = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-ts-bin-cfg", ORCA_TAILSCALE_BIN: "   " },
    homeDir: "/tmp/home",
    readFileOutcome: () => Promise.resolve({ ok: true, text: tomlWithTailscaleBin }),
  });
  expect(blankEnv.ok).toBe(true);
  expect(blankEnv.ok ? blankEnv.config.tailscaleBin : "").toBe("/opt/toml/bin/tailscale");

  const fromEnv = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-ts-bin-cfg", ORCA_TAILSCALE_BIN: "/opt/env/bin/tailscale" },
    homeDir: "/tmp/home",
    readFileOutcome: () => Promise.resolve({ ok: true, text: tomlWithTailscaleBin }),
  });
  expect(fromEnv.ok).toBe(true);
  expect(fromEnv.ok ? fromEnv.config.tailscaleBin : "").toBe("/opt/env/bin/tailscale");
});

it("renders real zh-CN and en help and error copy from @orca-board/i18n by default", async () => {
  const zhOut: string[] = [];
  const zhErr: string[] = [];
  const zhDeps = createDefaultCliDeps({
    env: { ORCA_HOME: "/tmp/orca-i18n-test", ORCA_LANG: "zh-CN" },
    homeDir: "/tmp/home",
    realHomeDir: "/tmp/home",
    writeStdout: (text) => { zhOut.push(text); },
    writeStderr: (text) => { zhErr.push(text); },
    readFileOutcome: () =>
      Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
  });
  expect(await runOrcaCli(["--help"], zhDeps)).toBe(CLI_EXIT_CODES.OK);
  expect(zhOut.join("")).toContain("用法");
  expect(zhOut.join("")).toContain("签发一次性码并在浏览器打开看板");
  expect(zhOut.join("")).not.toContain("cli.help.");

  expect(await runOrcaCli(["ls"], zhDeps)).toBe(CLI_EXIT_CODES.AUTH);
  const zhParsed = parseJson(zhErr.join(""), ErrSchema);
  expect(zhParsed.error.message).toContain("身份凭证");
  expect(zhParsed.error.detail).toContain("交办人凭证文件");

  const enOut: string[] = [];
  const enDeps = createDefaultCliDeps({
    env: { ORCA_HOME: "/tmp/orca-i18n-test", ORCA_LANG: "en" },
    homeDir: "/tmp/home",
    realHomeDir: "/tmp/home",
    writeStdout: (text) => { enOut.push(text); },
    writeStderr: () => undefined,
    readFileOutcome: () =>
      Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
  });
  expect(await runOrcaCli(["--help"], enDeps)).toBe(CLI_EXIT_CODES.OK);
  expect(enOut.join("")).toContain("Usage:");
  expect(enOut.join("")).toContain("Issue a one-time code and open the board");
});
