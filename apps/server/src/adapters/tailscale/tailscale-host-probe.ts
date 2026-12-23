import { execFile } from "node:child_process";
import {
  TAILSCALE_MAX_BUFFER_BYTES,
  TailscaleServeStatusSchema,
  classifyTailscaleExecResult,
  parseTailscaleJson,
  redactTailscaleDomains,
  type ParsedTailscaleRunningStatus,
  type TailscaleCommandOutcome,
  type TailscaleHostStatus,
  type TailscaleHostUnavailableReason,
  type TailscaleReadOnlyArgs,
  type TailscaleServeStatus,
} from "@orca-board/contract";
import { resolveTailscaleCommand } from "@orca-board/host-runtime";

const SERVE_STATUS_JSON_ARGS: TailscaleReadOnlyArgs = ["serve", "status", "--json"];

export type TailscaleStatusProbeRunner = (options: {
  readonly args: TailscaleReadOnlyArgs;
  readonly signal: AbortSignal;
}) => Promise<TailscaleCommandOutcome>;

export interface FailureReport {
  readonly key: string;
  readonly transient: boolean;
  readonly hostStatus: Extract<TailscaleHostStatus, { readonly status: "unavailable" }>;
  readonly fields: Readonly<Record<string, unknown>>;
}

export function formatProbeErrorDetail(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "tailscale probe failed";
}

export function createSubprocessStatusProbeRunner(options: {
  readonly bin: string;
  readonly timeoutMs: number;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform: NodeJS.Platform;
}): TailscaleStatusProbeRunner {
  const { bin, timeoutMs, env, platform } = options;
  return ({ args, signal }) =>
    new Promise<TailscaleCommandOutcome>((resolvePromise) => {
      try {
        const resolved = resolveTailscaleCommand({ bin, env, platform });
        execFile(
          resolved.bin,
          [...args],
          { timeout: timeoutMs, maxBuffer: TAILSCALE_MAX_BUFFER_BYTES, signal, env: resolved.env },
          (err, stdout, stderr) => { resolvePromise(classifyTailscaleExecResult(err, stdout, stderr)); },
        );
      } catch (err: unknown) {
        resolvePromise({ ok: false, kind: "exec_error", detail: formatProbeErrorDetail(err) });
      }
    });
}

function buildUnavailableStatus(
  reason: TailscaleHostUnavailableReason,
): Extract<TailscaleHostStatus, { readonly status: "unavailable" }> {
  return { status: "unavailable", reason };
}

export function buildExecErrorReport(detail: string, knownDnsName: string | null): FailureReport {
  return {
    key: "exec_error",
    transient: true,
    hostStatus: buildUnavailableStatus("exec_error"),
    fields: { reason: "exec_error", detail: redactTailscaleDomains(detail, knownDnsName) },
  };
}

export function buildFailureReport(parsed: ParsedTailscaleRunningStatus, knownDnsName: string | null): FailureReport {
  if (parsed.ok) {
    return {
      key: "missing_dns_name",
      transient: false,
      hostStatus: buildUnavailableStatus("missing_dns_name"),
      fields: { reason: "missing_dns_name" },
    };
  }
  switch (parsed.kind) {
    case "not_installed":
      return { key: "not_installed", transient: false, hostStatus: buildUnavailableStatus("not_installed"), fields: { reason: "not_installed" } };
    case "not_running": {
      const sanitizedState = redactTailscaleDomains(parsed.state, knownDnsName);
      return {
        key: `not_running:${sanitizedState}`,
        transient: false,
        hostStatus: buildUnavailableStatus("not_running"),
        fields: { reason: "not_running", backendState: sanitizedState },
      };
    }
    case "command_failed":
      return {
        key: "command_failed",
        transient: true,
        hostStatus: buildUnavailableStatus("command_failed"),
        fields: { reason: "command_failed", detail: redactTailscaleDomains(parsed.detail, knownDnsName) },
      };
    case "invalid_json":
      return {
        key: "invalid_json",
        transient: true,
        hostStatus: buildUnavailableStatus("invalid_json"),
        fields: { reason: "invalid_json", detail: redactTailscaleDomains(parsed.detail, knownDnsName) },
      };
  }
}

export type ServeProbeResult =
  | { readonly ok: true; readonly serveStatus: TailscaleServeStatus }
  | { readonly ok: false; readonly reason: string };

export async function probeServeStatus(
  runProbe: TailscaleStatusProbeRunner,
  signal: AbortSignal,
  knownDnsName: string,
): Promise<ServeProbeResult> {
  try {
    const outcome = await runProbe({ args: SERVE_STATUS_JSON_ARGS, signal });
    if (!outcome.ok) {
      const reason = outcome.kind === "not_installed" ? "not_installed" : redactTailscaleDomains(outcome.detail, knownDnsName);
      return { ok: false, reason };
    }
    const parsed = parseTailscaleJson(outcome.stdout, TailscaleServeStatusSchema);
    return parsed.ok
      ? { ok: true, serveStatus: parsed.data }
      : { ok: false, reason: redactTailscaleDomains(parsed.detail, knownDnsName) };
  } catch (err: unknown) {
    return { ok: false, reason: redactTailscaleDomains(formatProbeErrorDetail(err), knownDnsName) };
  }
}
