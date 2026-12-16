import {
  CLI_DETAIL_I18N_KEYS, defaultCliTranslator, type CliDetailKey, type CliTranslator,
} from "../shared/messages.ts";
import { LOOPBACK_HOST } from "../shared/paths.ts";
import {
  TAILSCALE_ADMIN_DNS_URL, TailscaleServeStatusSchema, buildServeCommand, createDefaultTailscaleRunner,
  evaluateTailscaleDnsAndHttps, findFunnelExposures, findMatchingHttpsServe, parseTailscaleJson,
  parseTailscaleRunningStatus, redactSensitiveDetail, resolveTailscalePairingBoardUrl,
  type TailscaleCommandOutcome, type TailscaleCommandRunner,
  type TailscaleReadOnlyArgs, type TailscaleServeStatus, type TailscaleStatus,
} from "./tailscale-schemas.ts";

export {
  TAILSCALE_ADMIN_DNS_URL, createDefaultTailscaleRunner,
  type TailscaleCommandOutcome, type TailscaleCommandRunner, type TailscaleReadOnlyArgs,
};

export type TailscaleIssueCode =
  | "not_installed"
  | "status_failed"
  | "not_running"
  | "missing_dns_name"
  | "magic_dns_disabled"
  | "https_disabled"
  | "serve_status_failed"
  | "serve_not_configured"
  | "funnel_enabled";

export interface TailscaleCheckIssue {
  readonly code: TailscaleIssueCode;
  readonly messageKey: CliDetailKey;
  readonly message: string;
  readonly command?: string;
}

export interface TailscaleCheckMatrix {
  readonly installed: boolean;
  readonly running: boolean;
  readonly magicDns: boolean;
  readonly https: boolean;
  readonly serve: boolean;
  readonly funnelDisabled: boolean;
}

export interface PublicTailscaleCheckReport {
  readonly ready: boolean;
  readonly backendTarget: string;
  readonly checks: TailscaleCheckMatrix;
  readonly issues: readonly TailscaleCheckIssue[];
  readonly suggestedCommands: readonly string[];
}

export interface TailscaleCheckReport extends PublicTailscaleCheckReport {
  readonly boardUrl: string | null;
  readonly dnsName: string | null;
}

export interface CheckTailscaleOptions {
  readonly backendPort: number;
  readonly runCommand?: TailscaleCommandRunner;
  readonly translator?: CliTranslator;
  readonly extraHomeDirs?: readonly string[];
}

export function toPublicTailscaleReport(report: TailscaleCheckReport): PublicTailscaleCheckReport {
  return {
    ready: report.ready,
    backendTarget: report.backendTarget,
    checks: report.checks,
    issues: report.issues,
    suggestedCommands: report.suggestedCommands,
  };
}

function makeIssue(
  code: TailscaleIssueCode,
  messageKey: CliDetailKey,
  translate: CliTranslator,
  params: Readonly<Record<string, string | number | boolean>>,
  command?: string,
): TailscaleCheckIssue {
  return {
    code,
    messageKey,
    message: translate(messageKey, { ...params }),
    ...(command !== undefined ? { command } : {}),
  };
}

function buildReport(params: {
  readonly backendTarget: string;
  readonly boardUrl: string | null;
  readonly dnsName: string | null;
  readonly checks: TailscaleCheckMatrix;
  readonly issues: readonly TailscaleCheckIssue[];
}): TailscaleCheckReport {
  const { checks, issues } = params;
  const ready =
    checks.installed && checks.running && checks.magicDns &&
    checks.https && checks.serve && checks.funnelDisabled && issues.length === 0;
  const seen = new Set<string>();
  const suggestedCommands: string[] = [];
  for (const issue of issues) {
    if (issue.command !== undefined && !seen.has(issue.command)) {
      seen.add(issue.command);
      suggestedCommands.push(issue.command);
    }
  }
  return {
    ready,
    backendTarget: params.backendTarget,
    boardUrl: ready ? params.boardUrl : null,
    dnsName: params.dnsName,
    checks,
    issues,
    suggestedCommands,
  };
}

function earlyFailedReport(
  backendTarget: string,
  installed: boolean,
  dnsName: string | null,
  issue: TailscaleCheckIssue,
): TailscaleCheckReport {
  return buildReport({
    backendTarget,
    boardUrl: null,
    dnsName,
    checks: { installed, running: false, magicDns: false, https: false, serve: false, funnelDisabled: true },
    issues: [issue],
  });
}

function isTailnetMagicDnsConfigured(status: TailscaleStatus): boolean {
  const suffix = (
    status.MagicDNSSuffix ??
    status.CurrentTailnet?.MagicDNSSuffix ??
    ""
  ).trim();
  return status.CurrentTailnet?.MagicDNSEnabled !== false && suffix.length > 0;
}

function evaluateDnsAndHttps(
  status: TailscaleStatus,
  dnsName: string | null,
  translate: CliTranslator,
  issues: TailscaleCheckIssue[],
): { readonly magicDns: boolean; readonly https: boolean; readonly allowedDomains: ReadonlySet<string> } {
  const evaluated = evaluateTailscaleDnsAndHttps(status, dnsName);
  if (!evaluated.magicDns) {
    if (dnsName === null && isTailnetMagicDnsConfigured(status)) {
      issues.push(
        makeIssue("missing_dns_name", CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_MISSING_DNS_NAME, translate, {
          adminUrl: TAILSCALE_ADMIN_DNS_URL,
        }),
      );
    } else {
      issues.push(
        makeIssue("magic_dns_disabled", CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_MAGIC_DNS_DISABLED, translate, {
          adminUrl: TAILSCALE_ADMIN_DNS_URL,
        }),
      );
    }
  }
  if (!evaluated.https) {
    issues.push(
      makeIssue("https_disabled", CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_HTTPS_DISABLED, translate, {
        adminUrl: TAILSCALE_ADMIN_DNS_URL,
      }),
    );
  }
  return evaluated;
}

function recordServeStatusFailure(params: {
  readonly rawDetail: string;
  readonly backendTarget: string;
  readonly dnsName: string | null;
  readonly extraHomeDirs: readonly string[];
  readonly translate: CliTranslator;
  readonly issues: TailscaleCheckIssue[];
}): { readonly serve: false; readonly funnelDisabled: true; readonly boardUrl: null } {
  const command = buildServeCommand(params.backendTarget, null);
  const detail = redactSensitiveDetail(params.rawDetail, {
    dnsName: params.dnsName,
    extraHomeDirs: params.extraHomeDirs,
  });
  params.issues.push(
    makeIssue("serve_status_failed", CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_SERVE_STATUS_FAILED, params.translate, { detail, command }, command),
  );
  return { serve: false, funnelDisabled: true, boardUrl: null };
}

async function evaluateServeConfiguration(params: {
  readonly runCommand: TailscaleCommandRunner;
  readonly status: TailscaleStatus;
  readonly backendPort: number;
  readonly backendTarget: string;
  readonly allowedDomains: ReadonlySet<string>;
  readonly dnsName: string | null;
  readonly extraHomeDirs: readonly string[];
  readonly translate: CliTranslator;
  readonly issues: TailscaleCheckIssue[];
}): Promise<{ readonly serve: boolean; readonly funnelDisabled: boolean; readonly boardUrl: string | null }> {
  const serveOut = await params.runCommand(["serve", "status", "--json"]);
  if (!serveOut.ok) {
    const rawDetail = serveOut.kind === "not_installed" ? "ENOENT" : serveOut.detail;
    return recordServeStatusFailure({ ...params, rawDetail });
  }
  const parsedServe = parseTailscaleJson(serveOut.stdout, TailscaleServeStatusSchema);
  if (!parsedServe.ok) {
    return recordServeStatusFailure({ ...params, rawDetail: parsedServe.detail });
  }
  const serveStatus: TailscaleServeStatus = parsedServe.data;
  const funnelExposures = findFunnelExposures(serveStatus, params.backendPort);
  for (const exposure of funnelExposures) {
    const command = `tailscale funnel --${exposure.mode}=${exposure.port} off`;
    params.issues.push(
      makeIssue("funnel_enabled", CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_FUNNEL_ENABLED, params.translate, { command }, command),
    );
  }
  const matched = findMatchingHttpsServe(serveStatus, params.allowedDomains, params.backendPort);
  if (matched === null && funnelExposures.length === 0) {
    const command = buildServeCommand(params.backendTarget, serveStatus);
    params.issues.push(
      makeIssue("serve_not_configured", CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_SERVE_NOT_CONFIGURED, params.translate, { backendTarget: params.backendTarget, command }, command),
    );
    return { serve: false, funnelDisabled: true, boardUrl: null };
  }
  if (funnelExposures.length > 0) {
    return { serve: matched !== null, funnelDisabled: false, boardUrl: null };
  }
  const boardUrl = resolveTailscalePairingBoardUrl({
    status: params.status,
    dnsName: params.dnsName,
    serveStatus,
    backendPort: params.backendPort,
  });
  return { serve: true, funnelDisabled: true, boardUrl };
}

async function loadRunningStatus(
  runCommand: TailscaleCommandRunner,
  backendTarget: string,
  extraHomeDirs: readonly string[],
  translate: CliTranslator,
): Promise<
  | { readonly ok: true; readonly status: TailscaleStatus; readonly dnsName: string | null }
  | { readonly ok: false; readonly report: TailscaleCheckReport }
> {
  const statusResult = parseTailscaleRunningStatus(await runCommand(["status", "--json"]));
  if (statusResult.ok) return statusResult;
  if (statusResult.kind === "not_installed") {
    const issue = makeIssue("not_installed", CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_NOT_INSTALLED, translate, { command: "tailscale up" }, "tailscale up");
    return { ok: false, report: earlyFailedReport(backendTarget, false, null, issue) };
  }
  if (statusResult.kind === "command_failed") {
    const detail = redactSensitiveDetail(statusResult.detail, { extraHomeDirs });
    const issue = makeIssue("status_failed", CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_STATUS_FAILED, translate, { detail }, "tailscale up");
    return { ok: false, report: earlyFailedReport(backendTarget, true, null, issue) };
  }
  if (statusResult.kind === "invalid_json") {
    const detail = redactSensitiveDetail(statusResult.detail, { extraHomeDirs });
    const command = "tailscale status --json";
    const issue = makeIssue(
      "status_failed",
      CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_INVALID_STATUS_JSON,
      translate,
      { detail, command },
      command,
    );
    return { ok: false, report: earlyFailedReport(backendTarget, true, null, issue) };
  }
  const issue = makeIssue("not_running", CLI_DETAIL_I18N_KEYS.TAILSCALE_ISSUE_NOT_RUNNING, translate, { state: statusResult.state, command: "tailscale up" }, "tailscale up");
  return { ok: false, report: earlyFailedReport(backendTarget, true, statusResult.dnsName, issue) };
}

export async function checkTailscaleSetup(options: CheckTailscaleOptions): Promise<TailscaleCheckReport> {
  const runCommand = options.runCommand ?? createDefaultTailscaleRunner();
  const translate = options.translator ?? defaultCliTranslator;
  const extraHomeDirs = options.extraHomeDirs ?? [];
  const backendTarget = `http://${LOOPBACK_HOST}:${String(options.backendPort)}`;
  const loaded = await loadRunningStatus(runCommand, backendTarget, extraHomeDirs, translate);
  if (!loaded.ok) return loaded.report;

  const issues: TailscaleCheckIssue[] = [];
  const dnsHttps = evaluateDnsAndHttps(loaded.status, loaded.dnsName, translate, issues);
  const serveCheck = await evaluateServeConfiguration({
    runCommand, status: loaded.status, backendPort: options.backendPort, backendTarget,
    allowedDomains: dnsHttps.allowedDomains, dnsName: loaded.dnsName, extraHomeDirs, translate, issues,
  });

  return buildReport({
    backendTarget,
    boardUrl: serveCheck.boardUrl,
    dnsName: loaded.dnsName,
    checks: { installed: true, running: true, magicDns: dnsHttps.magicDns, https: dnsHttps.https, serve: serveCheck.serve, funnelDisabled: serveCheck.funnelDisabled },
    issues,
  });
}
