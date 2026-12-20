import { expect, it } from "vitest";
import {
  TailscaleServeStatusSchema,
  evaluateTailscaleDnsAndHttps,
  findFunnelExposures,
  findMatchingHttpsServe,
  resolveTailscalePairingBoardUrl,
  splitTailscaleHostPort,
} from "./tailscale-serve.ts";
import type { TailscaleStatus } from "./tailscale-status.ts";

const BACKEND_PORT = 48120;
const DNS_HOST = "m1.tailnet.example";
const HTTPS_PREFIX = ["https", "://"].join("");
const HTTP_PREFIX = ["http", "://"].join("");

function makeReadyStatus(overrides: Partial<TailscaleStatus> = {}): TailscaleStatus {
  return {
    BackendState: "Running",
    MagicDNSSuffix: "tailnet.example",
    CurrentTailnet: { MagicDNSEnabled: true, MagicDNSSuffix: "tailnet.example" },
    CertDomains: [DNS_HOST],
    Self: { DNSName: `${DNS_HOST}.` },
    ...overrides,
  };
}

function makeHttpsServe(httpsPort: 443 | 8443, targetPort = BACKEND_PORT, funnel = false) {
  const key = `${DNS_HOST}:${String(httpsPort)}`;
  return TailscaleServeStatusSchema.parse({
    TCP: { [String(httpsPort)]: { HTTPS: true } },
    Web: {
      [key]: {
        Handlers: { "/": { Proxy: `${HTTP_PREFIX}127.0.0.1:${String(targetPort)}` } },
      },
    },
    ...(funnel ? { AllowFunnel: { [key]: true } } : {}),
  });
}

it("resolves canonical https:// origin omitting :443 and keeping :8443", () => {
  expect(
    resolveTailscalePairingBoardUrl({
      status: makeReadyStatus(),
      serveStatus: makeHttpsServe(443),
      backendPort: BACKEND_PORT,
    }),
  ).toBe(`${HTTPS_PREFIX}${DNS_HOST}`);

  expect(
    resolveTailscalePairingBoardUrl({
      status: makeReadyStatus(),
      serveStatus: makeHttpsServe(8443),
      backendPort: BACKEND_PORT,
    }),
  ).toBe(`${HTTPS_PREFIX}${DNS_HOST}:8443`);
});

it("returns null when not running, MagicDNS or HTTPS disabled, serve missing or wrong port, Funnel enabled, or port invalid", () => {
  const emptyServe = TailscaleServeStatusSchema.parse({});
  const ready443 = makeHttpsServe(443);
  expect(resolveTailscalePairingBoardUrl({ status: makeReadyStatus({ BackendState: "NeedsLogin" }), serveStatus: ready443, backendPort: BACKEND_PORT })).toBeNull();
  expect(resolveTailscalePairingBoardUrl({ status: makeReadyStatus({ MagicDNSSuffix: "", CurrentTailnet: { MagicDNSEnabled: false } }), serveStatus: ready443, backendPort: BACKEND_PORT })).toBeNull();
  expect(resolveTailscalePairingBoardUrl({ status: makeReadyStatus({ CertDomains: [] }), serveStatus: ready443, backendPort: BACKEND_PORT })).toBeNull();
  expect(resolveTailscalePairingBoardUrl({ status: makeReadyStatus(), serveStatus: emptyServe, backendPort: BACKEND_PORT })).toBeNull();
  expect(resolveTailscalePairingBoardUrl({ status: makeReadyStatus(), serveStatus: makeHttpsServe(443, BACKEND_PORT + 1), backendPort: BACKEND_PORT })).toBeNull();
  expect(resolveTailscalePairingBoardUrl({ status: makeReadyStatus(), serveStatus: makeHttpsServe(443, BACKEND_PORT, true), backendPort: BACKEND_PORT })).toBeNull();
  expect(resolveTailscalePairingBoardUrl({ status: makeReadyStatus(), serveStatus: ready443, backendPort: 0 })).toBeNull();
});

it("detects Funnel across HTTPS web handlers and TCP/TLS-terminated forwards and splits host:port", () => {
  expect(splitTailscaleHostPort("M1.Tailnet.Example.:8443")).toEqual({ host: DNS_HOST, port: "8443" });
  expect(splitTailscaleHostPort("m1.tailnet.example:70000")).toBeNull();
  expect(splitTailscaleHostPort("m1.tailnet.example:0")).toBeNull();

  const funnelServe = TailscaleServeStatusSchema.parse({
    TCP: {
      "443": { HTTPS: true },
      "8443": { TCPForward: `127.0.0.1:${String(BACKEND_PORT)}` },
      "8444": { TCPForward: `:${String(BACKEND_PORT)}`, TerminateTLS: DNS_HOST },
    },
    Web: {
      [`${DNS_HOST}:443`]: {
        Handlers: { "/sub": { Proxy: `${HTTP_PREFIX}localhost:${String(BACKEND_PORT)}` } },
      },
    },
    AllowFunnel: { [`${DNS_HOST}:443`]: true, [`${DNS_HOST}:8443`]: true, "8444": true },
  });
  expect(findFunnelExposures(funnelServe, BACKEND_PORT)).toEqual([
    { port: "443", mode: "https" },
    { port: "8443", mode: "tcp" },
    { port: "8444", mode: "tls-terminated-tcp" },
  ]);

  const evalRes = evaluateTailscaleDnsAndHttps(makeReadyStatus(), DNS_HOST);
  expect(evalRes.magicDns).toBe(true);
  expect(evalRes.https).toBe(true);
  expect(findMatchingHttpsServe(funnelServe, evalRes.allowedDomains, BACKEND_PORT)).toBeNull();
});
