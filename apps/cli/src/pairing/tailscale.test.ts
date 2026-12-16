import { expect, it } from "vitest";
import { createI18nCliTranslator } from "../shared/messages.ts";
import { createDefaultTailscaleRunner } from "./tailscale-schemas.ts";
import {
  TAILSCALE_ADMIN_DNS_URL,
  checkTailscaleSetup,
  type TailscaleCommandOutcome,
  type TailscaleCommandRunner,
  type TailscaleReadOnlyArgs,
} from "./tailscale.ts";

const READY_STATUS_JSON = JSON.stringify({
  BackendState: "Running",
  MagicDNSSuffix: "tailnet.example",
  CurrentTailnet: {
    MagicDNSEnabled: true,
    MagicDNSSuffix: "tailnet.example",
  },
  CertDomains: ["m1.tailnet.example"],
  Self: { DNSName: "m1.tailnet.example." },
});

const READY_SERVE_JSON = JSON.stringify({
  TCP: { "443": { HTTPS: true } },
  Web: {
    "m1.tailnet.example:443": {
      Handlers: { "/": { Proxy: "http://127.0.0.1:47821" } },
    },
  },
});

function createRunner(
  statusOutcome: TailscaleCommandOutcome,
  serveOutcome: TailscaleCommandOutcome,
  recorded?: TailscaleReadOnlyArgs[],
): TailscaleCommandRunner {
  return (args) => {
    recorded?.push(args);
    return Promise.resolve(args[0] === "status" ? statusOutcome : serveOutcome);
  };
}

it("passes when MagicDNS, HTTPS, and tailscale serve HTTPS proxy are configured without Funnel and only runs read-only commands", async () => {
  const calls: TailscaleReadOnlyArgs[] = [];
  const report = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: createRunner(
      { ok: true, stdout: READY_STATUS_JSON },
      { ok: true, stdout: READY_SERVE_JSON },
      calls,
    ),
  });

  expect(report.ready).toBe(true);
  expect(report.boardUrl).toBe("https://m1.tailnet.example");
  expect(report.dnsName).toBe("m1.tailnet.example");
  expect(report.checks).toEqual({
    installed: true,
    running: true,
    magicDns: true,
    https: true,
    serve: true,
    funnelDisabled: true,
  });
  expect(report.issues).toEqual([]);
  expect(report.suggestedCommands).toEqual([]);
  expect(calls).toEqual([
    ["status", "--json"],
    ["serve", "status", "--json"],
  ]);
});

it("accepts non-443 HTTPS tailscale serve ports and localhost proxy targets", async () => {
  const customServe = JSON.stringify({
    TCP: { "8444": { HTTPS: true } },
    Web: {
      "m1.tailnet.example:8444": {
        Handlers: { "/": { Proxy: "http://localhost:49100/" } },
      },
    },
  });
  const report = await checkTailscaleSetup({
    backendPort: 49100,
    runCommand: createRunner(
      { ok: true, stdout: READY_STATUS_JSON },
      { ok: true, stdout: customServe },
    ),
  });

  expect(report.ready).toBe(true);
  expect(report.boardUrl).toBe("https://m1.tailnet.example:8444");
});

it("reports missing tailscale binary or non-running state with manual tailscale up command", async () => {
  const missing = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: createRunner(
      { ok: false, kind: "not_installed" },
      { ok: false, kind: "not_installed" },
    ),
  });
  expect(missing.ready).toBe(false);
  expect(missing.checks.installed).toBe(false);
  expect(missing.issues.map((i) => i.code)).toEqual(["not_installed"]);
  expect(missing.suggestedCommands).toEqual(["tailscale up"]);

  const needsLogin = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: createRunner(
      { ok: true, stdout: JSON.stringify({ BackendState: "NeedsLogin" }) },
      { ok: true, stdout: "{}" },
    ),
  });
  expect(needsLogin.ready).toBe(false);
  expect(needsLogin.checks.installed).toBe(true);
  expect(needsLogin.checks.running).toBe(false);
  expect(needsLogin.issues.map((i) => i.code)).toEqual(["not_running"]);
  expect(needsLogin.suggestedCommands).toEqual(["tailscale up"]);
});

it("reports disabled MagicDNS, disabled HTTPS, and missing tailscale serve with exact commands", async () => {
  const noDnsNoHttps = JSON.stringify({
    BackendState: "Running",
    MagicDNSSuffix: "",
    CurrentTailnet: { MagicDNSEnabled: false },
    CertDomains: [],
    Self: { DNSName: "" },
  });
  const report = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: createRunner(
      { ok: true, stdout: noDnsNoHttps },
      { ok: true, stdout: "{}" },
    ),
    translator: createI18nCliTranslator("en"),
  });

  expect(report.ready).toBe(false);
  expect(report.checks.magicDns).toBe(false);
  expect(report.checks.https).toBe(false);
  expect(report.checks.serve).toBe(false);
  expect(report.issues.map((i) => i.code)).toEqual([
    "magic_dns_disabled",
    "https_disabled",
    "serve_not_configured",
  ]);
  expect(report.issues[0]?.message).toContain(TAILSCALE_ADMIN_DNS_URL);
  expect(report.issues[1]?.message).toContain("Certificate Transparency");
  expect(report.suggestedCommands).toEqual([
    "tailscale serve --bg http://127.0.0.1:47821",
  ]);
});

it("suggests an unused alternate HTTPS port when port 443 and 8443 are already occupied and rejects plain HTTP serve", async () => {
  const occupiedServe = JSON.stringify({
    TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "80": { HTTP: true } },
    Web: {
      "m1.tailnet.example:443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } },
      },
      "m1.tailnet.example:8443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:5230" } },
      },
      "m1.tailnet.example:80": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:47821" } },
      },
    },
  });
  const report = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: createRunner(
      { ok: true, stdout: READY_STATUS_JSON },
      { ok: true, stdout: occupiedServe },
    ),
  });

  expect(report.ready).toBe(false);
  expect(report.checks.serve).toBe(false);
  expect(report.suggestedCommands).toEqual([
    "tailscale serve --bg --https=8444 http://127.0.0.1:47821",
  ]);
});

it("rejects Tailscale Funnel exposure per ADR 0014 and gives the exact disable command", async () => {
  const funnelServe = JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "m1.tailnet.example:443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:47821" } },
      },
    },
    AllowFunnel: { "m1.tailnet.example:443": true },
  });
  const report = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: createRunner(
      { ok: true, stdout: READY_STATUS_JSON },
      { ok: true, stdout: funnelServe },
    ),
  });

  expect(report.ready).toBe(false);
  expect(report.boardUrl).toBeNull();
  expect(report.checks.serve).toBe(true);
  expect(report.checks.funnelDisabled).toBe(false);
  expect(report.issues.map((i) => i.code)).toEqual(["funnel_enabled"]);
  expect(report.suggestedCommands).toEqual(["tailscale funnel --https=443 off"]);
});

it("surfaces malformed tailscale JSON and command errors cleanly without throwing", async () => {
  const badStatus = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: createRunner(
      { ok: true, stdout: "{not-json" },
      { ok: true, stdout: "{}" },
    ),
  });
  expect(badStatus.ready).toBe(false);
  expect(badStatus.issues.map((i) => i.code)).toEqual(["status_failed"]);
  expect(badStatus.issues[0]?.messageKey).toBe("cli.tailscale.issue.invalid_status_json");

  const missingDnsStatus = JSON.stringify({
    BackendState: "Running",
    MagicDNSSuffix: "tailnet.example",
    CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: ["m1.tailnet.example"],
    Self: {},
  });
  const missingDns = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: createRunner(
      { ok: true, stdout: missingDnsStatus },
      { ok: true, stdout: "{}" },
    ),
    translator: createI18nCliTranslator("en"),
  });
  expect(missingDns.ready).toBe(false);
  expect(missingDns.issues[0]?.code).toBe("missing_dns_name");
  expect(missingDns.issues[0]?.messageKey).toBe("cli.tailscale.issue.missing_dns_name");
  expect(missingDns.issues[0]?.message).toContain("Self.DNSName");

  const serveDenied = await checkTailscaleSetup({
    backendPort: 47821,
    runCommand: createRunner(
      { ok: true, stdout: READY_STATUS_JSON },
      { ok: false, kind: "failed", detail: "permission denied" },
    ),
  });
  expect(serveDenied.ready).toBe(false);
  expect(serveDenied.issues.map((i) => i.code)).toEqual(["serve_status_failed"]);
  expect(serveDenied.suggestedCommands).toEqual([
    "tailscale serve --bg http://127.0.0.1:47821",
  ]);
});

it("converts synchronous exec/resolution errors in createDefaultTailscaleRunner into exec_error outcomes", async () => {
  const invalidBinRunner = createDefaultTailscaleRunner({ bin: "tailscale\0invalid" });
  const execErrOutcome = await invalidBinRunner(["status", "--json"]);
  expect(execErrOutcome.ok).toBe(false);
  expect(!execErrOutcome.ok ? execErrOutcome.kind : "").toBe("exec_error");
});
