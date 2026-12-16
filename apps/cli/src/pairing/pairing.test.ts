import { ORPCError } from "@orpc/client";
import { ALL_ERROR_CODES, contract, parseJson } from "@orca-board/contract";
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { expect, it } from "vitest";
import { z } from "zod";
import { normalizeTransportError } from "../shared/client.ts";
import { parseDeviceCommandArgs } from "./device-command.ts";
import { CLI_EXIT_CODES, mapErrorCodeToExitCode } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, createI18nCliTranslator } from "../shared/messages.ts";
import { executeOpenCommand } from "./open-command.ts";
import { formatPairingScreenContent, parsePairCommandArgs } from "./pair-command.ts";
import { renderTerminalQrCode } from "./qr.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";

const ErrSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    aiHint: z.string(),
    detailKey: z.string().optional(),
    detail: z.string().optional(),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  }),
});

const TailscaleReportSchema = z.strictObject({
  ready: z.boolean(),
  backendTarget: z.string(),
  checks: z.object({
    installed: z.boolean(),
    running: z.boolean(),
    magicDns: z.boolean(),
    https: z.boolean(),
    serve: z.boolean(),
    funnelDisabled: z.boolean(),
  }),
  issues: z.array(z.unknown()),
  suggestedCommands: z.array(z.string()),
});

const OWNER_CRED_JSON = JSON.stringify({
  token: "owner_token_0123456789abcdef0123456789abcdef",
});

function createBaseDeps(
  overrides: Partial<Parameters<typeof createDefaultCliDeps>[0]> = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const deps = createDefaultCliDeps({
    env: { ORCA_HOME: "/tmp/orca-unit-seg2", ORCA_LANG: "zh-CN" },
    homeDir: "/tmp/home",
    realHomeDir: "/tmp/home",
    writeStdout: (t) => { stdout.push(t); },
    writeStderr: (t) => { stderr.push(t); },
    readFileOutcome: (filePath) =>
      filePath.endsWith("owner-credential.json")
        ? Promise.resolve({ ok: true, text: OWNER_CRED_JSON })
        : Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
    ...overrides,
  });
  return { deps, getStdout: () => stdout.join(""), getStderr: () => stderr.join("") };
}

it("maps all Segment 1 and Segment 2 error codes and normalizes DEVICE_NOT_FOUND and RATE_LIMITED", () => {
  expect(ALL_ERROR_CODES.map((c) => [c, mapErrorCodeToExitCode(c)])).toContainEqual([
    "DEVICE_NOT_FOUND",
    CLI_EXIT_CODES.ERROR,
  ]);
  expect(mapErrorCodeToExitCode("RATE_LIMITED")).toBe(CLI_EXIT_CODES.ERROR);

  const notFound = normalizeTransportError(
    new ORPCError("DEVICE_NOT_FOUND", {
      defined: true,
      status: 404,
      data: {
        params: { deviceId: "dev:0194b8c2a1f04e7b" },
        retryable: false,
        aiHint: "verify_device_id",
      },
    }),
    "http://127.0.0.1:47821/api",
  );
  expect(notFound.exitCode).toBe(CLI_EXIT_CODES.ERROR);
  expect(notFound.envelope.error.code).toBe("DEVICE_NOT_FOUND");
  expect(notFound.envelope.error.aiHint).toBe("verify_device_id");
  expect(notFound.envelope.error.aiHintText).toContain("orca device ls");

  const limited = normalizeTransportError(
    new ORPCError("RATE_LIMITED", {
      defined: true,
      status: 429,
      data: {
        params: { retryAfterMs: 1000 },
        retryable: true,
        aiHint: "retry_with_backoff",
      },
    }),
    "http://127.0.0.1:47821/api",
  );
  expect(limited.exitCode).toBe(CLI_EXIT_CODES.ERROR);
  expect(limited.envelope.error.code).toBe("RATE_LIMITED");
  expect(limited.envelope.error.retryable).toBe(true);
});

it("renders high-contrast compact terminal QR codes and localized pairing screen without raw #code in plain text", () => {
  const qr = renderTerminalQrCode("https://m1.tailnet.example/#code=secret_code_1234567890");
  const lines = qr.split("\n");
  expect(lines.length).toBeGreaterThan(10);
  expect(lines.every((line) => line.startsWith("\x1b[30;47m") && line.endsWith("\x1b[0m"))).toBe(true);
  expect(/[▀▄█ ]/u.test(qr)).toBe(true);

  const zhScreen = formatPairingScreenContent({
    pairingUrl: "https://m1.tailnet.example/#code=secret_code_1234567890",
    boardUrl: "https://m1.tailnet.example",
    shortCode: "AB23CD45",
    expiresAt: "2026-12-06T12:03:00Z",
    ttlSeconds: 180,
    translator: createI18nCliTranslator("zh-CN"),
  });
  expect(zhScreen).toContain("AB23-CD45");
  expect(zhScreen).toContain("https://m1.tailnet.example");
  expect(zhScreen).not.toContain("secret_code_1234567890");
  expect(zhScreen).toContain("iPhone/iPad");

  const enScreen = formatPairingScreenContent({
    pairingUrl: "https://m1.tailnet.example/#code=secret_code_1234567890",
    boardUrl: "https://m1.tailnet.example",
    shortCode: "AB23CD45",
    expiresAt: "2026-12-06T12:03:00Z",
    ttlSeconds: 180,
    translator: createI18nCliTranslator("en"),
  });
  expect(enScreen).toContain("AB23-CD45");
  expect(enScreen).toContain("Home Screen");
});

it("refuses orca pair in non-TTY and when Tailscale is not ready before contacting backend", async () => {
  let fetchCalls = 0;
  const nonTty = createBaseDeps({
    pairingScreen: {
      isInteractiveTty: () => false,
      show: () => Promise.resolve({ reason: "user_exit" }),
    },
    fetchImpl: () => {
      fetchCalls += 1;
      return Promise.reject(new Error("should not call backend"));
    },
  });
  expect(await runOrcaCli(["pair"], nonTty.deps)).toBe(CLI_EXIT_CODES.USAGE);
  expect(parseJson(nonTty.getStderr(), ErrSchema).error.detailKey).toBe(
    CLI_DETAIL_I18N_KEYS.PAIR_REQUIRES_TTY,
  );

  const noTs = createBaseDeps({
    pairingScreen: {
      isInteractiveTty: () => true,
      show: () => Promise.resolve({ reason: "user_exit" }),
    },
    runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed" }),
    fetchImpl: () => {
      fetchCalls += 1;
      return Promise.reject(new Error("should not call backend"));
    },
  });
  expect(await runOrcaCli(["pair"], noTs.deps)).toBe(CLI_EXIT_CODES.USAGE);
  const noTsErr = parseJson(noTs.getStderr(), ErrSchema);
  expect(noTsErr.error.detailKey).toBe(CLI_DETAIL_I18N_KEYS.TAILSCALE_NOT_READY);
  expect(noTsErr.error.params["commands"]).toBe("tailscale up");
  expect(fetchCalls).toBe(0);
});

it("validates pair --name and device revoke arguments strictly", () => {
  expect(parsePairCommandArgs(["--name", "My Phone"])).toEqual({
    ok: true,
    help: false,
    deviceName: "My Phone",
  });
  expect(parsePairCommandArgs(["--name", "bad\nname"]).ok).toBe(false);

  expect(parseDeviceCommandArgs(["revoke", "dev:0194b8c2a1f04e7b"])).toEqual({
    ok: true,
    kind: "revoke",
    deviceId: "dev:0194b8c2a1f04e7b",
  });
  expect(parseDeviceCommandArgs(["revoke", "--device-id", "dev:0194b8c2a1f04e7b"])).toEqual({
    ok: true,
    kind: "revoke",
    deviceId: "dev:0194b8c2a1f04e7b",
  });
  expect(parseDeviceCommandArgs(["revoke"]).ok).toBe(false);
  expect(parseDeviceCommandArgs(["revoke", "not-valid-id"]).ok).toBe(false);
  expect(
    parseDeviceCommandArgs(["revoke", "dev:0194b8c2a1f04e7b", "--device-id", "dev:0194b8c2a1f04e7b"])
      .ok,
  ).toBe(false);
});

it("prints localized help for pair, device, and tailscale and runs orca tailscale check with exit codes 0 and 1", async () => {
  const helpCtx = createBaseDeps({
    env: { ORCA_HOME: "/tmp/orca-unit-seg2", ORCA_LANG: "en" },
  });
  expect(await runOrcaCli(["--help"], helpCtx.deps)).toBe(CLI_EXIT_CODES.OK);
  expect(helpCtx.getStdout()).toContain("pair");
  expect(helpCtx.getStdout()).toContain("device");
  expect(helpCtx.getStdout()).toContain("tailscale");

  for (const helpArgv of [
    ["pair", "--help"],
    ["device", "--help"],
    ["device", "ls", "--help"],
    ["device", "revoke", "--help"],
    ["tailscale", "--help"],
    ["tailscale", "check", "--help"],
  ]) {
    const subCtx = createBaseDeps({
      env: { ORCA_HOME: "/tmp/orca-unit-seg2", ORCA_LANG: "zh-CN" },
    });
    expect(await runOrcaCli(helpArgv, subCtx.deps)).toBe(CLI_EXIT_CODES.OK);
    expect(subCtx.getStdout().length).toBeGreaterThan(20);
  }

  const tsFailCtx = createBaseDeps({
    runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed" }),
  });
  expect(await runOrcaCli(["tailscale", "check"], tsFailCtx.deps)).toBe(
    CLI_EXIT_CODES.ERROR,
  );
  const parsedFail = parseJson(tsFailCtx.getStdout(), TailscaleReportSchema);
  expect(parsedFail.ready).toBe(false);
  expect(parsedFail.suggestedCommands).toEqual(["tailscale up"]);
});

it("executeOpenCommand prefers boardUrl by default, emits localized notice on fallback, and respects explicitUrl/ORCA_URL", async () => {
  const tsOrigin = ["https", "://m1.tailnet.example"].join("");
  const localOrigin = ["http", "://127.0.0.1:48210"].join("");
  const makeFetch = (boardUrl: string | null) => () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          code: "one_time_code_0123456789abcdef",
          shortCode: "AB23CD45",
          expiresAt: "2026-12-06T12:03:00Z",
          ttlSeconds: 180,
          boardUrl,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  const baseOpts = {
    router: contract,
    baseUrl: localOrigin,
    apiBaseUrl: `${localOrigin}/api`,
    token: "owner_token_0123456789abcdef0123456789abcdef",
    openBrowser: () => Promise.resolve({ opened: true }),
  };

  const tsRes = await executeOpenCommand({ ...baseOpts, fetchImpl: makeFetch(tsOrigin) });
  expect(tsRes.ok && tsRes.output.url).toBe(`${tsOrigin}/#code=one_time_code_0123456789abcdef`);
  expect(tsRes.ok ? tsRes.output.noticeKey : "err").toBeUndefined();

  const fallbackEn = await executeOpenCommand({
    ...baseOpts,
    translator: createI18nCliTranslator("en"),
    fetchImpl: makeFetch(null),
  });
  expect(fallbackEn.ok && fallbackEn.output.noticeKey).toBe(CLI_DETAIL_I18N_KEYS.OPEN_TAILSCALE_FALLBACK_NOTICE);
  expect(fallbackEn.ok && fallbackEn.output.notice).toBe(enMessages[CLI_DETAIL_I18N_KEYS.OPEN_TAILSCALE_FALLBACK_NOTICE]);

  const fallbackZh = await executeOpenCommand({ ...baseOpts, fetchImpl: makeFetch(null) });
  expect(fallbackZh.ok && fallbackZh.output.notice).toBe(zhCnMessages[CLI_DETAIL_I18N_KEYS.OPEN_TAILSCALE_FALLBACK_NOTICE]);

  const explicitFlag = await executeOpenCommand({
    ...baseOpts,
    explicitUrl: true,
    fetchImpl: makeFetch(tsOrigin),
  });
  expect(explicitFlag.ok && explicitFlag.output.url).toBe(`${localOrigin}/#code=one_time_code_0123456789abcdef`);
  expect(explicitFlag.ok ? explicitFlag.output.noticeKey : "err").toBeUndefined();

  const explicitEnv = await executeOpenCommand({
    ...baseOpts,
    env: { ORCA_URL: localOrigin },
    fetchImpl: makeFetch(null),
  });
  expect(explicitEnv.ok ? explicitEnv.output.noticeKey : "err").toBeUndefined();
});
