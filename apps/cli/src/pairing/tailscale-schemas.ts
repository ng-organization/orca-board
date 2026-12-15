import { execFile } from "node:child_process";
import { homedir, hostname } from "node:os";
import {
  TAILSCALE_MAX_BUFFER_BYTES,
  TAILSCALE_TIMEOUT_MS,
  classifyTailscaleExecResult,
  normalizeTailscaleDnsName,
  parseTailscaleJson,
  parseTailscaleRunningStatus,
  redactTailscaleDomains,
  type TailscaleCommandOutcome,
  type TailscaleCommandRunner,
  type TailscaleReadOnlyArgs,
  type TailscaleStatus,
} from "@orca-board/contract";
import { z } from "zod";
import { LOOPBACK_HOST } from "../shared/paths.ts";

export {
  normalizeTailscaleDnsName as normalizeDnsName,
  parseTailscaleJson,
  parseTailscaleRunningStatus,
  type TailscaleCommandOutcome,
  type TailscaleCommandRunner,
  type TailscaleReadOnlyArgs,
  type TailscaleStatus,
};

export const TAILSCALE_ADMIN_DNS_URL = "https://login.tailscale.com/admin/dns";
const CANDIDATE_ALT_HTTPS_PORTS = [8443, 8444, 8445, 8446, 8447, 8448, 8449, 8450];
const UNIX_HOME_PATTERN = /\/(?:home|Users)\/[^/\s:'"`]+/gu;

export const TailscaleServeStatusSchema = z.looseObject({
  TCP: z.record(z.string(), z.looseObject({ HTTPS: z.boolean().optional(), HTTP: z.boolean().optional(), TCPForward: z.string().optional(), TerminateTLS: z.string().optional() })).nullable().optional(),
  Web: z.record(z.string(), z.looseObject({ Handlers: z.record(z.string(), z.looseObject({ Proxy: z.string().optional() })).nullable().optional() })).nullable().optional(),
  AllowFunnel: z.record(z.string(), z.boolean()).nullable().optional(),
});

export type TailscaleServeStatus = z.infer<typeof TailscaleServeStatusSchema>;

export function createDefaultTailscaleRunner(
  bin = "tailscale",
): TailscaleCommandRunner {
  return (args: TailscaleReadOnlyArgs) =>
    new Promise<TailscaleCommandOutcome>((resolvePromise) => {
      execFile(
        bin,
        [...args],
        { timeout: TAILSCALE_TIMEOUT_MS, maxBuffer: TAILSCALE_MAX_BUFFER_BYTES },
        (err, stdout, stderr) => {
          resolvePromise(classifyTailscaleExecResult(err, stdout, stderr));
        },
      );
    });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function replaceLiteralCaseInsensitive(
  input: string,
  needle: string,
  replacement: string,
): string {
  if (needle.length < 2) return input;
  return input.replace(new RegExp(escapeRegExp(needle), "giu"), replacement);
}

export function redactSensitiveDetail(
  raw: string,
  options?: {
    readonly dnsName?: string | null;
    readonly extraHomeDirs?: readonly string[];
  },
): string {
  let text = redactTailscaleDomains(raw, options?.dnsName);
  const homeCandidates = [homedir(), ...(options?.extraHomeDirs ?? [])]
    .map((dir) => dir.trim().replace(/\/+$/u, ""))
    .filter((dir) => dir.length > 1)
    .sort((a, b) => b.length - a.length);
  for (const dir of homeCandidates) {
    text = text.split(dir).join("<redacted-home>");
  }
  text = text.replace(UNIX_HOME_PATTERN, "<redacted-home>");
  const host = hostname().trim();
  if (host.length >= 2) {
    text = replaceLiteralCaseInsensitive(text, host, "<redacted-host>");
    const shortHost = host.split(".")[0] ?? "";
    if (shortHost.length >= 2 && shortHost !== host) {
      text = replaceLiteralCaseInsensitive(text, shortHost, "<redacted-host>");
    }
  }
  return text;
}

function splitHostPort(hostPort: string): {
  readonly host: string;
  readonly port: string;
} | null {
  const colonIdx = hostPort.lastIndexOf(":");
  if (colonIdx <= 0 || colonIdx === hostPort.length - 1) return null;
  const host = hostPort.slice(0, colonIdx).replace(/\.+$/u, "").toLowerCase();
  const port = hostPort.slice(colonIdx + 1);
  if (host.length === 0 || !/^[1-9][0-9]{0,4}$/u.test(port)) return null;
  return { host, port };
}

function isLoopbackHost(host: string): boolean {
  return (
    host === LOOPBACK_HOST ||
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
  const parsed = splitHostPort(trimmed);
  return (
    parsed !== null &&
    isLoopbackHost(parsed.host) &&
    Number.parseInt(parsed.port, 10) === backendPort
  );
}

export function buildServeCommand(
  backendTarget: string,
  serveStatus: TailscaleServeStatus | null,
): string {
  const usedPorts = new Set<string>(Object.keys(serveStatus?.TCP ?? {}));
  for (const hostPort of Object.keys(serveStatus?.Web ?? {})) {
    const parsed = splitHostPort(hostPort);
    if (parsed !== null) usedPorts.add(parsed.port);
  }
  if (!usedPorts.has("443")) {
    return `tailscale serve --bg ${backendTarget}`;
  }
  const altPort =
    CANDIDATE_ALT_HTTPS_PORTS.find((p) => !usedPorts.has(String(p))) ?? 8443;
  return `tailscale serve --bg --https=${String(altPort)} ${backendTarget}`;
}

export interface FunnelExposure {
  readonly port: string;
  readonly mode: "https" | "tcp" | "tls-terminated-tcp";
}

function isPortFunnelEnabled(
  allowFunnel: Readonly<Record<string, boolean>>,
  port: string,
): boolean {
  for (const [key, enabled] of Object.entries(allowFunnel)) {
    if (!enabled) continue;
    if (key === port || splitHostPort(key)?.port === port) return true;
  }
  return false;
}

export function findFunnelExposures(
  serveStatus: TailscaleServeStatus,
  backendPort: number,
): readonly FunnelExposure[] {
  const allowFunnel = serveStatus.AllowFunnel ?? {};
  const found = new Map<string, FunnelExposure>();

  for (const [hostPort, webCfg] of Object.entries(serveStatus.Web ?? {})) {
    if (allowFunnel[hostPort] !== true) continue;
    const parsed = splitHostPort(hostPort);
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

  return [...found.values()].sort((a, b) =>
    Number.parseInt(a.port, 10) - Number.parseInt(b.port, 10),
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
    const parsed = splitHostPort(hostPort);
    if (parsed === null || tcp[parsed.port]?.HTTPS !== true) continue;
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
