import { z } from "zod";
import { parseJson } from "../api-definition/parse-json.ts";

export const TAILSCALE_TIMEOUT_MS = 10_000;
export const TAILSCALE_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

const LOOPBACK_HOST_HEADER_PATTERN = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/iu;
const IPV4_LITERAL_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const FORBIDDEN_DNS_CHAR_PATTERN = /[\s/:[\]]/u;
const PORT_NUMBER_PATTERN = /^[1-9]\d{0,4}$/u;
const TS_DOMAIN_PATTERN = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net\.?/giu;

export type TailscaleReadOnlyArgs =
  | readonly ["status", "--json"]
  | readonly ["serve", "status", "--json"];

export type TailscaleCommandOutcome =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly kind: "not_installed" }
  | { readonly ok: false; readonly kind: "failed"; readonly detail: string }
  | { readonly ok: false; readonly kind: "exec_error"; readonly detail: string };

export type TailscaleCommandRunner = (
  args: TailscaleReadOnlyArgs,
) => Promise<TailscaleCommandOutcome>;

export const TailscaleStatusSchema = z.looseObject({
  BackendState: z.string().optional(),
  MagicDNSSuffix: z.string().optional(),
  CurrentTailnet: z
    .looseObject({
      MagicDNSEnabled: z.boolean().optional(),
      MagicDNSSuffix: z.string().optional(),
    })
    .nullable()
    .optional(),
  CertDomains: z.array(z.string()).nullable().optional(),
  Self: z.looseObject({ DNSName: z.string().optional() }).nullable().optional(),
});

export type TailscaleStatus = z.infer<typeof TailscaleStatusSchema>;

export type ParsedTailscaleRunningStatus =
  | {
      readonly ok: true;
      readonly status: TailscaleStatus;
      readonly dnsName: string | null;
    }
  | { readonly ok: false; readonly kind: "not_installed" }
  | { readonly ok: false; readonly kind: "command_failed"; readonly detail: string }
  | { readonly ok: false; readonly kind: "invalid_json"; readonly detail: string }
  | {
      readonly ok: false;
      readonly kind: "not_running";
      readonly state: string;
      readonly dnsName: string | null;
    };

export type TailscaleHostUnavailableReason =
  | "not_installed"
  | "not_running"
  | "command_failed"
  | "invalid_json"
  | "missing_dns_name"
  | "exec_error";

export type TailscaleHostStatus =
  | { readonly status: "pending" }
  | { readonly status: "ready" }
  | {
      readonly status: "unavailable";
      readonly reason: TailscaleHostUnavailableReason;
    };

function isEnoentError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    err.code === "ENOENT"
  );
}

export function classifyTailscaleExecResult(
  err: unknown,
  stdout: string,
  stderr: string,
): TailscaleCommandOutcome {
  if (err === null || err === undefined) {
    return { ok: true, stdout };
  }
  if (isEnoentError(err)) {
    return { ok: false, kind: "not_installed" };
  }
  const stderrText = stderr.trim();
  const fallback =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "tailscale command failed";
  return {
    ok: false,
    kind: "failed",
    detail: stderrText.length > 0 ? stderrText : fallback,
  };
}

export function parseTailscaleJson<T>(
  raw: string,
  schema: z.ZodType<T>,
):
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly detail: string } {
  try {
    return { ok: true, data: parseJson(raw, schema) };
  } catch (err: unknown) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export function normalizeTailscaleDnsName(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim().replace(/\.+$/u, "").toLowerCase();
  if (
    trimmed.length === 0 ||
    FORBIDDEN_DNS_CHAR_PATTERN.test(trimmed) ||
    IPV4_LITERAL_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function parseTailscaleRunningStatus(
  outcome: TailscaleCommandOutcome,
): ParsedTailscaleRunningStatus {
  if (!outcome.ok) {
    return outcome.kind === "not_installed"
      ? { ok: false, kind: "not_installed" }
      : { ok: false, kind: "command_failed", detail: outcome.detail };
  }
  const parsed = parseTailscaleJson(outcome.stdout, TailscaleStatusSchema);
  if (!parsed.ok) {
    return { ok: false, kind: "invalid_json", detail: parsed.detail };
  }
  const state = parsed.data.BackendState ?? "Unknown";
  const dnsName = normalizeTailscaleDnsName(parsed.data.Self?.DNSName);
  if (state !== "Running") {
    return { ok: false, kind: "not_running", state, dnsName };
  }
  return { ok: true, status: parsed.data, dnsName };
}

const REDACTED_TS_DOMAIN = "<redacted-ts-domain>";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function redactSingleKnownDomain(text: string, rawDomain: string): string {
  const clean = rawDomain.trim().replace(/\.+$/u, "");
  if (clean.length < 2) return text;
  let out = text;
  const firstDot = clean.indexOf(".");
  const suffix = firstDot > 0 ? clean.slice(firstDot + 1) : "";
  if (suffix.includes(".") && suffix.length >= 3) {
    const suffixPattern = new RegExp(
      `[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.${escapeRegExp(suffix)}\\.?`,
      "giu",
    );
    out = out.replace(suffixPattern, REDACTED_TS_DOMAIN);
  }
  return out.replace(
    new RegExp(`${escapeRegExp(clean)}\\.?`, "giu"),
    REDACTED_TS_DOMAIN,
  );
}

export function redactTailscaleDomains(
  raw: string,
  dnsName?: string | Iterable<string> | null,
): string {
  let text = raw.replace(TS_DOMAIN_PATTERN, REDACTED_TS_DOMAIN);
  if (dnsName === undefined || dnsName === null) {
    return text;
  }
  const candidates = typeof dnsName === "string" ? [dnsName] : dnsName;
  for (const candidate of candidates) {
    text = redactSingleKnownDomain(text, candidate);
  }
  return text;
}

function extractNormalizedHostFromHeader(hostHeader: string): string | null {
  const colonIdx = hostHeader.indexOf(":");
  if (colonIdx < 0) {
    return IPV4_LITERAL_PATTERN.test(hostHeader) ? null : hostHeader;
  }
  if (colonIdx === 0 || hostHeader.indexOf(":", colonIdx + 1) !== -1) {
    return null;
  }
  const hostPart = hostHeader.slice(0, colonIdx);
  const portPart = hostHeader.slice(colonIdx + 1);
  if (
    hostPart.length === 0 ||
    IPV4_LITERAL_PATTERN.test(hostPart) ||
    !PORT_NUMBER_PATTERN.test(portPart) ||
    Number.parseInt(portPart, 10) > 65535
  ) {
    return null;
  }
  return hostPart;
}

export function isAllowedRequestHostHeader(
  hostHeader: string | undefined,
  extraAllowedHosts: ReadonlySet<string>,
): boolean {
  if (hostHeader === undefined || hostHeader.trim().length === 0) {
    return true;
  }
  const normalized = hostHeader.trim().toLowerCase();
  if (LOOPBACK_HOST_HEADER_PATTERN.test(normalized)) {
    return true;
  }
  const hostOnly = extractNormalizedHostFromHeader(normalized);
  return hostOnly !== null && extraAllowedHosts.has(hostOnly);
}

export function isWellFormedNonLoopbackDomainHostHeader(
  hostHeader: string | undefined,
): boolean {
  if (hostHeader === undefined || hostHeader.trim().length === 0) {
    return false;
  }
  const normalized = hostHeader.trim().toLowerCase();
  if (LOOPBACK_HOST_HEADER_PATTERN.test(normalized)) {
    return false;
  }
  const hostOnly = extractNormalizedHostFromHeader(normalized);
  return hostOnly !== null && normalizeTailscaleDnsName(hostOnly) !== null;
}
