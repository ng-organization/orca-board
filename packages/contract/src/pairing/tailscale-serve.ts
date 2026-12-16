import { z } from "zod";
import {
  normalizeTailscaleDnsName,
  type TailscaleStatus,
} from "./tailscale-status.ts";

const LOOPBACK_IPV4_HOST = "127.0.0.1";
const PORT_DIGITS_PATTERN = /^[1-9][0-9]{0,4}$/u;

export const TailscaleServeStatusSchema = z.looseObject({
  TCP: z
    .record(
      z.string(),
      z.looseObject({
        HTTPS: z.boolean().optional(),
        HTTP: z.boolean().optional(),
        TCPForward: z.string().optional(),
        TerminateTLS: z.string().optional(),
      }),
    )
    .nullable()
    .optional(),
  Web: z
    .record(
      z.string(),
      z.looseObject({
        Handlers: z
          .record(z.string(), z.looseObject({ Proxy: z.string().optional() }))
          .nullable()
          .optional(),
      }),
    )
    .nullable()
    .optional(),
  AllowFunnel: z.record(z.string(), z.boolean()).nullable().optional(),
});

export type TailscaleServeStatus = z.infer<typeof TailscaleServeStatusSchema>;

export interface FunnelExposure {
  readonly port: string;
  readonly mode: "https" | "tcp" | "tls-terminated-tcp";
}

export interface TailscaleDnsAndHttpsEvaluation {
  readonly magicDns: boolean;
  readonly https: boolean;
  readonly allowedDomains: ReadonlySet<string>;
}

export function splitTailscaleHostPort(hostPort: string): {
  readonly host: string;
  readonly port: string;
} | null {
  const colonIdx = hostPort.lastIndexOf(":");
  if (colonIdx <= 0 || colonIdx === hostPort.length - 1) return null;
  const host = hostPort.slice(0, colonIdx).replace(/\.+$/u, "").toLowerCase();
  const port = hostPort.slice(colonIdx + 1);
  if (host.length === 0 || !PORT_DIGITS_PATTERN.test(port)) return null;
  const portNum = Number.parseInt(port, 10);
  if (portNum < 1 || portNum > 65535) return null;
  return { host, port };
}

function isLoopbackHost(host: string): boolean {
  return (
    host === LOOPBACK_IPV4_HOST ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]"
  );
}

function proxyTargetsBackendPort(
  proxyRaw: string | undefined,
  backendPort: number,
  requireRootPath: boolean,
): boolean {
  if (proxyRaw === undefined || proxyRaw.trim().length === 0) return false;
  try {
    const parsed = new URL(proxyRaw.trim());
    const allowedProto = requireRootPath
      ? parsed.protocol === "http:"
      : parsed.protocol === "http:" ||
        parsed.protocol === "https:" ||
        parsed.protocol === "https+insecure:";
    if (!allowedProto || !isLoopbackHost(parsed.hostname)) return false;
    const defaultPort = parsed.protocol === "http:" ? 80 : 443;
    const parsedPort =
      parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : defaultPort;
    if (parsedPort !== backendPort) return false;
    return !requireRootPath || parsed.pathname === "/" || parsed.pathname === "";
  } catch (err: unknown) {
    if (err instanceof TypeError) return false;
    throw err;
  }
}

function tcpForwardTargetsBackendPort(
  forwardRaw: string | undefined,
  backendPort: number,
): boolean {
  if (forwardRaw === undefined) return false;
  const trimmed = forwardRaw.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.includes("://")) {
    return proxyTargetsBackendPort(trimmed, backendPort, false);
  }
  if (trimmed === `:${String(backendPort)}` || trimmed === String(backendPort)) {
    return true;
  }
  const parsed = splitTailscaleHostPort(trimmed);
  return (
    parsed !== null &&
    isLoopbackHost(parsed.host) &&
    Number.parseInt(parsed.port, 10) === backendPort
  );
}

function isPortFunnelEnabled(
  allowFunnel: Readonly<Record<string, boolean>>,
  port: string,
): boolean {
  for (const [key, enabled] of Object.entries(allowFunnel)) {
    if (!enabled) continue;
    if (key === port || splitTailscaleHostPort(key)?.port === port) return true;
  }
  return false;
}

export function evaluateTailscaleDnsAndHttps(
  status: TailscaleStatus,
  dnsName: string | null,
): TailscaleDnsAndHttpsEvaluation {
  const suffix = (
    status.MagicDNSSuffix ??
    status.CurrentTailnet?.MagicDNSSuffix ??
    ""
  ).trim();
  const magicDns =
    status.CurrentTailnet?.MagicDNSEnabled !== false &&
    suffix.length > 0 &&
    dnsName !== null;
  const certDomains = (status.CertDomains ?? [])
    .map((entry) => normalizeTailscaleDnsName(entry))
    .filter((entry): entry is string => entry !== null);
  const https =
    certDomains.length > 0 && (dnsName === null || certDomains.includes(dnsName));
  const allowedDomains = new Set<string>(certDomains);
  if (dnsName !== null) allowedDomains.add(dnsName);
  return { magicDns, https, allowedDomains };
}

export function findFunnelExposures(
  serveStatus: TailscaleServeStatus,
  backendPort: number,
): readonly FunnelExposure[] {
  const allowFunnel = serveStatus.AllowFunnel ?? {};
  const found = new Map<string, FunnelExposure>();

  for (const [hostPort, webCfg] of Object.entries(serveStatus.Web ?? {})) {
    if (allowFunnel[hostPort] !== true) continue;
    const parsed = splitTailscaleHostPort(hostPort);
    if (parsed === null) continue;
    const handlers = Object.values(webCfg.Handlers ?? {});
    if (handlers.some((h) => proxyTargetsBackendPort(h.Proxy, backendPort, false))) {
      found.set(`https:${parsed.port}`, { port: parsed.port, mode: "https" });
    }
  }

  for (const [port, tcpCfg] of Object.entries(serveStatus.TCP ?? {})) {
    if (!tcpForwardTargetsBackendPort(tcpCfg.TCPForward, backendPort)) continue;
    if (!isPortFunnelEnabled(allowFunnel, port)) continue;
    const mode =
      tcpCfg.TerminateTLS !== undefined && tcpCfg.TerminateTLS.length > 0
        ? "tls-terminated-tcp"
        : "tcp";
    found.set(`${mode}:${port}`, { port, mode });
  }

  return [...found.values()].sort(
    (a, b) => Number.parseInt(a.port, 10) - Number.parseInt(b.port, 10),
  );
}

export function findMatchingHttpsServe(
  serveStatus: TailscaleServeStatus,
  allowedDomains: ReadonlySet<string>,
  backendPort: number,
): { readonly port: string; readonly boardUrl: string } | null {
  const tcp = serveStatus.TCP ?? {};
  const web = serveStatus.Web ?? {};

  for (const [hostPort, webCfg] of Object.entries(web)) {
    const parsed = splitTailscaleHostPort(hostPort);
    if (parsed === null || tcp[parsed.port]?.HTTPS !== true) continue;
    if (normalizeTailscaleDnsName(parsed.host) === null) continue;
    if (allowedDomains.size > 0 && !allowedDomains.has(parsed.host)) continue;
    if (!proxyTargetsBackendPort(webCfg.Handlers?.["/"]?.Proxy, backendPort, true)) {
      continue;
    }
    const boardUrl =
      parsed.port === "443"
        ? `https://${parsed.host}`
        : `https://${parsed.host}:${parsed.port}`;
    return { port: parsed.port, boardUrl };
  }
  return null;
}

export function resolveTailscalePairingBoardUrl(params: {
  readonly status: TailscaleStatus;
  readonly dnsName?: string | null;
  readonly serveStatus: TailscaleServeStatus;
  readonly backendPort: number;
}): string | null {
  if (
    !Number.isInteger(params.backendPort) ||
    params.backendPort < 1 ||
    params.backendPort > 65535
  ) {
    return null;
  }
  if (params.status.BackendState !== "Running") {
    return null;
  }
  const dnsName =
    params.dnsName !== undefined
      ? params.dnsName
      : normalizeTailscaleDnsName(params.status.Self?.DNSName);
  if (dnsName === null) {
    return null;
  }
  const dnsHttps = evaluateTailscaleDnsAndHttps(params.status, dnsName);
  if (!dnsHttps.magicDns || !dnsHttps.https) {
    return null;
  }
  if (findFunnelExposures(params.serveStatus, params.backendPort).length > 0) {
    return null;
  }
  return (
    findMatchingHttpsServe(
      params.serveStatus,
      dnsHttps.allowedDomains,
      params.backendPort,
    )?.boardUrl ?? null
  );
}
