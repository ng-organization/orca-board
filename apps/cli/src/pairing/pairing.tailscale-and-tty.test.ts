import { hostname } from "node:os";
import { ORPCError } from "@orpc/client";
import { contract, parseJson } from "@orca-board/contract";
import { encode } from "uqr";
import { expect, it } from "vitest";
import { z } from "zod";
import { normalizeTransportError } from "../shared/client.ts";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, createI18nCliTranslator } from "../shared/messages.ts";
import { executeOpenCommand } from "./open-command.ts";
import { createDefaultPairingScreenSession, renderTerminalQrCode } from "./qr.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import {
  TAILSCALE_ADMIN_DNS_URL,
  checkTailscaleSetup,
  type TailscaleCommandRunner,
} from "./tailscale.ts";
import { buildTailscaleNotReadyFailure } from "./tailscale-command.ts";

const ErrSchema = z.object({
  error: z.object({
    code: z.string(),
    retryable: z.boolean(),
    aiHint: z.string(),
    detailKey: z.string().optional(),
    detail: z.string().optional(),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  }),
});

const READY_STATUS = JSON.stringify({
  BackendState: "Running",
  MagicDNSSuffix: "tailnet.example",
  CurrentTailnet: { MagicDNSEnabled: true },
  CertDomains: ["m1.tailnet.example"],
  Self: { DNSName: "m1.tailnet.example." },
});

function makeRunner(statusOut: string, serveOut: string): TailscaleCommandRunner {
  return (args) =>
    Promise.resolve({ ok: true, stdout: args[0] === "status" ? statusOut : serveOut });
}

it("repro #1: blocks Tailscale Funnel across secondary ports, subpath handlers, and TCPForward entries", async () => {
  const multiPortFunnel = JSON.stringify({
    TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
    Web: {
      "m1.tailnet.example:443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:47821" } },
      },
      "m1.tailnet.example:8443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:47821" } },
      },
    },
    AllowFunnel: { "m1.tailnet.example:8443": true },
  });
  const res1 = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: makeRunner(READY_STATUS, multiPortFunnel),
  });
  expect(res1.ready).toBe(false);
  expect(res1.checks.funnelDisabled).toBe(false);
  expect(res1.boardUrl).toBeNull();
  expect(res1.suggestedCommands).toContain("tailscale funnel --https=8443 off");

  const subpathFunnel = JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "m1.tailnet.example:443": {
        Handlers: { "/api": { Proxy: "http://127.0.0.1:47821" } },
      },
    },
    AllowFunnel: { "m1.tailnet.example:443": true },
  });
  const res2 = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: makeRunner(READY_STATUS, subpathFunnel),
  });
  expect(res2.ready).toBe(false);
  expect(res2.checks.funnelDisabled).toBe(false);
  expect(res2.suggestedCommands).toContain("tailscale funnel --https=443 off");

  const tcpForwardFunnel = JSON.stringify({
    TCP: { "8443": { TCPForward: "127.0.0.1:47821" } },
    Web: {},
    AllowFunnel: { "m1.tailnet.example:8443": true },
  });
  const res3 = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: makeRunner(READY_STATUS, tcpForwardFunnel),
  });
  expect(res3.ready).toBe(false);
  expect(res3.checks.funnelDisabled).toBe(false);
  expect(res3.suggestedCommands).toContain("tailscale funnel --tcp=8443 off");
});

it("repro #2: omits dnsName/boardUrl from orca tailscale check stdout and redacts hostname, ts.net domain, and home dir from error details", async () => {
  const readyServe = JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "m1.tailnet.example:443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:47821" } },
      },
    },
  });
  const out1: string[] = [];
  const code1 = await runOrcaCli(
    ["tailscale", "check", "--port", "47821"],
    createDefaultCliDeps({
      env: { ORCA_HOME: "/tmp/orca-rev-2", ORCA_LANG: "en" },
      homeDir: "/tmp/home-secret-user",
      realHomeDir: "/tmp/home-secret-user",
      writeStdout: (t) => { out1.push(t); },
      writeStderr: () => undefined,
      readFileOutcome: () => Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
      runTailscaleCommand: makeRunner(READY_STATUS, readyServe),
    }),
  );
  expect(code1).toBe(CLI_EXIT_CODES.OK);
  const rawStdout = out1.join("");
  expect(rawStdout).not.toContain("m1.tailnet.example");
  expect(rawStdout).not.toContain("boardUrl");
  expect(rawStdout).not.toContain("dnsName");

  const localHost = hostname();
  const fakeTsDomain = ["secret", "my-net", "ts", "net"].join(".");
  const leakedDetail = `failed on ${localHost} (${fakeTsDomain}) at /tmp/home-secret-user/.config/ts`;
  const out2: string[] = [];
  const code2 = await runOrcaCli(
    ["tailscale", "check", "--port", "47821"],
    createDefaultCliDeps({
      env: { ORCA_HOME: "/tmp/orca-rev-2", ORCA_LANG: "en" },
      homeDir: "/tmp/home-secret-user",
      realHomeDir: "/tmp/home-secret-user",
      writeStdout: (t) => { out2.push(t); },
      writeStderr: () => undefined,
      readFileOutcome: () => Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
      runTailscaleCommand: () =>
        Promise.resolve({ ok: false, kind: "failed", detail: leakedDetail }),
    }),
  );
  expect(code2).toBe(CLI_EXIT_CODES.ERROR);
  const errStdout = out2.join("");
  expect(errStdout).not.toContain(localHost);
  expect(errStdout).not.toContain(fakeTsDomain);
  expect(errStdout).not.toContain("/tmp/home-secret-user");
});

it("repro #3: orca open uses pairing.create on unified contract router", async () => {
  const calls: string[] = [];
  const result = await executeOpenCommand({
    router: contract,
    baseUrl: "http://127.0.0.1:47821",
    apiBaseUrl: "http://127.0.0.1:47821/api",
    token: "owner_token_0123456789abcdef0123456789abcdef",
    openBrowser: () => Promise.resolve({ opened: true }),
    fetchImpl: (req) => {
      calls.push(`${req.method} ${new URL(req.url).pathname}`);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            code: "one_time_code_0123456789abcdef",
            shortCode: "AB23CD45",
            expiresAt: "2026-12-06T12:03:00Z",
            ttlSeconds: 180,
            boardUrl: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    },
  });
  expect(result.ok).toBe(true);
  expect(calls).toEqual(["POST /api/pairing"]);
  expect(result.ok ? result.output.url : "").toBe(
    "http://127.0.0.1:47821/#code=one_time_code_0123456789abcdef",
  );
});

it("repro #4b: checks TTY before reading owner credential and returns strict boolean from isInteractiveTty", async () => {
  const defaultSession = createDefaultPairingScreenSession();
  expect(typeof defaultSession.isInteractiveTty()).toBe("boolean");

  let credReadCount = 0;
  const stderr: string[] = [];
  const code = await runOrcaCli(
    ["pair"],
    createDefaultCliDeps({
      env: { ORCA_HOME: "/tmp/orca-rev-tty", ORCA_LANG: "en" },
      homeDir: "/tmp/home",
      realHomeDir: "/tmp/home",
      writeStdout: () => undefined,
      writeStderr: (t) => { stderr.push(t); },
      readFileOutcome: () => {
        credReadCount += 1;
        return Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" });
      },
      pairingScreen: {
        isInteractiveTty: () => false,
        show: () => Promise.resolve({ reason: "user_exit" }),
      },
    }),
  );
  expect(code).toBe(CLI_EXIT_CODES.USAGE);
  expect(credReadCount).toBe(0);
  expect(parseJson(stderr.join(""), ErrSchema).error.detailKey).toBe(
    CLI_DETAIL_I18N_KEYS.PAIR_REQUIRES_TTY,
  );
});

it("repro #4c/#4d: sets retryable=true on raw 429 fallback, preserves admin URL + CT reminder in pair not-ready error, and validates --port even with ORCA_URL", async () => {
  const raw429 = normalizeTransportError(
    new ORPCError("TOO_MANY_REQUESTS", { status: 429 }),
    "http://127.0.0.1:47821/api",
  );
  expect(raw429.envelope.error.code).toBe("RATE_LIMITED");
  expect(raw429.envelope.error.retryable).toBe(true);

  const noHttpsReport = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: makeRunner(
      JSON.stringify({
        BackendState: "Running",
        MagicDNSSuffix: "tailnet.example",
        CurrentTailnet: { MagicDNSEnabled: true },
        CertDomains: [],
        Self: { DNSName: "m1.tailnet.example." },
      }),
      "{}",
    ),
    translator: createI18nCliTranslator("en"),
  });
  const pairFailure = buildTailscaleNotReadyFailure(
    noHttpsReport,
    createI18nCliTranslator("en"),
  );
  expect(pairFailure.envelope.error.detail).toContain(TAILSCALE_ADMIN_DNS_URL);
  expect(pairFailure.envelope.error.detail).toContain("Certificate Transparency");
  expect(pairFailure.envelope.error.detail).toContain(
    "tailscale serve --bg http://127.0.0.1:47821",
  );

  const stderr: string[] = [];
  const badPortCode = await runOrcaCli(
    ["tailscale", "check", "--port", "not-a-port"],
    createDefaultCliDeps({
      env: {
        ORCA_HOME: "/tmp/orca-rev-port",
        ORCA_URL: "http://127.0.0.1:47821",
        ORCA_LANG: "en",
      },
      homeDir: "/tmp/home",
      realHomeDir: "/tmp/home",
      writeStdout: () => undefined,
      writeStderr: (t) => { stderr.push(t); },
      readFileOutcome: () => Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
    }),
  );
  expect(badPortCode).toBe(CLI_EXIT_CODES.USAGE);
  expect(parseJson(stderr.join(""), ErrSchema).error.code).toBe("INVALID_INPUT");
});

it("repro #5a: rendered half-block terminal QR decodes back to the exact uqr matrix", () => {
  const url = "https://m1.tailnet.example/#code=verify_matrix_0123456789abcdef";
  const expected = encode(url, { ecc: "M", border: 2 }).data;
  const rendered = renderTerminalQrCode(url);
  const decoded: boolean[][] = [];
  for (const line of rendered.split("\n")) {
    const stripped = line.slice("\x1b[30;47m".length, -"\x1b[0m".length);
    const top: boolean[] = [];
    const bottom: boolean[] = [];
    for (const ch of stripped) {
      top.push(ch === "█" || ch === "▀");
      bottom.push(ch === "█" || ch === "▄");
    }
    decoded.push(top, bottom);
  }
  const trimmed = decoded.slice(0, expected.length);
  expect(trimmed).toEqual(expected);
});
