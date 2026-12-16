import { execFile } from "node:child_process";
import { homedir, hostname } from "node:os";
import {
  TAILSCALE_MAX_BUFFER_BYTES,
  TAILSCALE_TIMEOUT_MS,
  TailscaleServeStatusSchema,
  classifyTailscaleExecResult,
  evaluateTailscaleDnsAndHttps,
  findFunnelExposures,
  findMatchingHttpsServe,
  parseTailscaleJson,
  parseTailscaleRunningStatus,
  redactTailscaleDomains,
  resolveTailscalePairingBoardUrl,
  splitTailscaleHostPort,
  type TailscaleCommandOutcome,
  type TailscaleCommandRunner,
  type TailscaleReadOnlyArgs,
  type TailscaleServeStatus,
  type TailscaleStatus,
} from "@orca-board/contract";
import { resolveTailscaleCommand } from "@orca-board/host-runtime";

export {
  TailscaleServeStatusSchema,
  evaluateTailscaleDnsAndHttps,
  findFunnelExposures,
  findMatchingHttpsServe,
  parseTailscaleJson,
  parseTailscaleRunningStatus,
  resolveTailscalePairingBoardUrl,
  type TailscaleCommandOutcome,
  type TailscaleCommandRunner,
  type TailscaleReadOnlyArgs,
  type TailscaleServeStatus,
  type TailscaleStatus,
};

export const TAILSCALE_ADMIN_DNS_URL = "https://login.tailscale.com/admin/dns";
const CANDIDATE_ALT_HTTPS_PORTS = [8443, 8444, 8445, 8446, 8447, 8448, 8449, 8450];
const UNIX_HOME_PATTERN = /\/(?:home|Users)\/[^/\s:'"`]+/gu;

interface DefaultTailscaleRunnerOptions {
  readonly bin?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export function createDefaultTailscaleRunner(
  options?: string | DefaultTailscaleRunnerOptions,
): TailscaleCommandRunner {
  const normalized: DefaultTailscaleRunnerOptions =
    typeof options === "string" ? { bin: options } : (options ?? {});
  return (args: TailscaleReadOnlyArgs) =>
    new Promise<TailscaleCommandOutcome>((resolvePromise) => {
      try {
        const resolved = resolveTailscaleCommand({
          bin: normalized.bin,
          env: normalized.env,
        });
        execFile(
          resolved.bin,
          [...args],
          {
            timeout: TAILSCALE_TIMEOUT_MS,
            maxBuffer: TAILSCALE_MAX_BUFFER_BYTES,
            env: resolved.env,
          },
          (err, stdout, stderr) => {
            resolvePromise(classifyTailscaleExecResult(err, stdout, stderr));
          },
        );
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        resolvePromise({ ok: false, kind: "exec_error", detail });
      }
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

export function buildServeCommand(
  backendTarget: string,
  serveStatus: TailscaleServeStatus | null,
): string {
  const usedPorts = new Set<string>(Object.keys(serveStatus?.TCP ?? {}));
  for (const hostPort of Object.keys(serveStatus?.Web ?? {})) {
    const parsed = splitTailscaleHostPort(hostPort);
    if (parsed !== null) usedPorts.add(parsed.port);
  }
  if (!usedPorts.has("443")) {
    return `tailscale serve --bg ${backendTarget}`;
  }
  const altPort =
    CANDIDATE_ALT_HTTPS_PORTS.find((p) => !usedPorts.has(String(p))) ?? 8443;
  return `tailscale serve --bg --https=${String(altPort)} ${backendTarget}`;
}
