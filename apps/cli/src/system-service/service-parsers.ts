import type { DiagnosticCheckItem } from "@orca-board/contract";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import type { CommandExecResult } from "./service-platform.ts";
import { DARWIN_SERVICE_PROCESS_TYPE } from "./service-spec.ts";
import type { ServiceOpContext } from "./service-types.ts";

export const LAUNCHCTL_TIMEOUT_MS = 10_000;

export function isNotLoadedLaunchctlPrint(res: CommandExecResult): boolean {
  if (res.exitCode === 113) return true;
  const combined = `${res.stderr}\n${res.stdout}`.toLowerCase();
  return (
    combined.includes("could not find service") ||
    combined.includes("could not find domain") ||
    combined.includes("no such process") ||
    combined.includes("not found")
  );
}

export interface ParsedSystemdShow {
  readonly loadState: string;
  readonly activeState: string;
  readonly subState: string;
  readonly unitFileState: string;
  readonly mainPid: number | null;
  readonly execMainStatus: number | null;
}

export function parseSystemctlShowOutput(stdout: string): ParsedSystemdShow {
  const map = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const eqIdx = rawLine.indexOf("=");
    if (eqIdx <= 0) continue;
    map.set(rawLine.slice(0, eqIdx).trim(), rawLine.slice(eqIdx + 1).trim());
  }
  const parsedPid = Number.parseInt(map.get("MainPID") ?? "", 10);
  const parsedExit = Number.parseInt(map.get("ExecMainStatus") ?? "", 10);
  return {
    loadState: map.get("LoadState") ?? "unknown",
    activeState: map.get("ActiveState") ?? "unknown",
    subState: map.get("SubState") ?? "unknown",
    unitFileState: map.get("UnitFileState") ?? "unknown",
    mainPid: Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null,
    execMainStatus: Number.isInteger(parsedExit) ? parsedExit : null,
  };
}

export function parseLingerOutput(stdout: string): boolean | null {
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed === "Linger=yes") return true;
    if (trimmed === "Linger=no") return false;
  }
  return null;
}

export interface ParsedLaunchctlPrint {
  readonly state: string;
  readonly pid: number | null;
  readonly lastExitCode: number | null;
}

export function parseLaunchctlPrintOutput(stdout: string): ParsedLaunchctlPrint {
  let state = "unknown";
  let pid: number | null = null;
  let lastExitCode: number | null = null;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (state === "unknown" && trimmed.startsWith("state = ")) {
      state = trimmed.slice("state = ".length).trim();
    } else if (pid === null && trimmed.startsWith("pid = ")) {
      const parsed = Number.parseInt(trimmed.slice("pid = ".length).trim(), 10);
      if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
    } else if (lastExitCode === null && trimmed.startsWith("last exit code = ")) {
      const val = trimmed.slice("last exit code = ".length).trim();
      if (/^-?\d+$/u.test(val)) lastExitCode = Number.parseInt(val, 10);
    }
  }
  return { state, pid, lastExitCode };
}

export function parseLaunchdPlistSessionType(plistText: string): string | null {
  const match = /<key>LimitLoadToSessionType<\/key>\s*<string>([^<]+)<\/string>/u.exec(plistText);
  const value = match?.[1]?.trim();
  return value !== undefined && value.length > 0 ? value : null;
}

export function parseLaunchdPlistProcessType(plistText: string): string | null {
  const match = /<key>ProcessType<\/key>\s*<string>([^<]*)<\/string>/u.exec(plistText);
  const value = match?.[1]?.trim();
  return value !== undefined && value.length > 0 ? value : null;
}

export function parseLaunchctlSpawnType(stdout: string): string | null {
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("spawn type = ")) {
      const value = trimmed.slice("spawn type = ".length).trim();
      if (value.length > 0) return value;
    }
  }
  return null;
}

export interface PlistProcessTypeRewriteResult {
  readonly changed: boolean;
  readonly content: string;
}

const PROCESS_TYPE_PAIR_PATTERN = /(<key>ProcessType<\/key>\s*)(?:<string>[^<]*<\/string>|<string\s*\/>)/u;
const PLIST_CLOSING_PATTERN = /(<\/dict>\s*<\/plist>\s*)$/u;

export function rewriteLaunchdPlistProcessType(
  plistText: string,
  targetProcessType: string = DARWIN_SERVICE_PROCESS_TYPE,
): PlistProcessTypeRewriteResult {
  const exactValue = /<key>ProcessType<\/key>\s*<string>([^<]*)<\/string>/u.exec(plistText)?.[1];
  if (exactValue === targetProcessType) return { changed: false, content: plistText };
  if (PROCESS_TYPE_PAIR_PATTERN.test(plistText)) {
    const content = plistText.replace(PROCESS_TYPE_PAIR_PATTERN, `$1<string>${targetProcessType}</string>`);
    return { changed: content !== plistText, content };
  }
  if (!PLIST_CLOSING_PATTERN.test(plistText)) return { changed: false, content: plistText };
  const eol = plistText.includes("\r\n") ? "\r\n" : "\n";
  const indent = /^([ \t]+)<key>/mu.exec(plistText)?.[1] ?? "  ";
  const inserted = `${indent}<key>ProcessType</key>${eol}${indent}<string>${targetProcessType}</string>${eol}`;
  const content = plistText.replace(PLIST_CLOSING_PATTERN, `${inserted}$1`);
  return { changed: content !== plistText, content };
}

type SpawnTypeQueryResult =
  | { readonly kind: "loaded"; readonly spawnType: string | null }
  | { readonly kind: "not_loaded" }
  | { readonly kind: "query_failed"; readonly detail: string };

function describeLaunchctlQueryFailure(res: CommandExecResult): string {
  if (res.timedOut) return "command timed out";
  if (res.spawnErrorCode !== null) return res.spawnErrorCode;
  const stderr = res.stderr.trim();
  if (stderr.length > 0) return stderr;
  const stdout = res.stdout.trim();
  if (stdout.length > 0) return stdout;
  return `exit code ${String(res.exitCode)}`;
}

async function queryRunningDarwinSpawnType(ctx: ServiceOpContext, plistText: string): Promise<SpawnTypeQueryResult> {
  const uid = ctx.adapter.getUid();
  if (uid === null) return { kind: "query_failed", detail: "unable to determine numeric account uid" };
  const userDomain = `user/${String(uid)}`;
  const desktopDomain = "gui/uid".replace("uid", String(uid));
  const domains = parseLaunchdPlistSessionType(plistText) === "Background"
    ? [userDomain, desktopDomain]
    : [desktopDomain, userDomain];
  let lastFailure: string | null = null;
  for (const domain of domains) {
    const res = await ctx.adapter.runCommand("launchctl", ["print", `${domain}/${ctx.spec.identity.darwinLabel}`], LAUNCHCTL_TIMEOUT_MS);
    if (res.exitCode === 0 && !res.timedOut && res.spawnErrorCode === null) {
      return { kind: "loaded", spawnType: parseLaunchctlSpawnType(res.stdout) };
    }
    if (res.timedOut || res.spawnErrorCode !== null || !isNotLoadedLaunchctlPrint(res)) {
      lastFailure ??= describeLaunchctlQueryFailure(res);
    }
  }
  return lastFailure !== null ? { kind: "query_failed", detail: lastFailure } : { kind: "not_loaded" };
}

function buildPlistProcessTypeWarnCheck(
  processType: string | null,
  translator: CliTranslator,
): DiagnosticCheckItem {
  const summary = processType === null
    ? translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_SCHEDULING_MISSING, { expected: DARWIN_SERVICE_PROCESS_TYPE })
    : translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_SCHEDULING_NOT_INTERACTIVE, {
        processType,
        expected: DARWIN_SERVICE_PROCESS_TYPE,
      });
  return {
    id: "service_scheduling",
    status: "warn",
    summary,
    data: { processType, expectedProcessType: DARWIN_SERVICE_PROCESS_TYPE },
  };
}

export async function inspectDarwinServiceSchedulingCheck(
  ctx: ServiceOpContext,
  translator: CliTranslator,
): Promise<readonly DiagnosticCheckItem[]> {
  if (ctx.spec.platform !== "darwin") return [];
  const plistText = await ctx.adapter.readFileIfExists(ctx.spec.paths.serviceFile);
  if (plistText === null) return [];
  const processType = parseLaunchdPlistProcessType(plistText);
  if (processType !== DARWIN_SERVICE_PROCESS_TYPE) {
    return [buildPlistProcessTypeWarnCheck(processType, translator)];
  }
  const query = await queryRunningDarwinSpawnType(ctx, plistText);
  if (query.kind === "query_failed") {
    return [{
      id: "service_scheduling",
      status: "warn",
      summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_SCHEDULING_QUERY_FAILED, {
        expected: DARWIN_SERVICE_PROCESS_TYPE,
        detail: query.detail,
      }),
      data: { processType, expectedProcessType: DARWIN_SERVICE_PROCESS_TYPE, queryError: query.detail },
    }];
  }
  if (query.kind === "loaded" && query.spawnType !== null && !/^interactive\b/iu.test(query.spawnType)) {
    return [{
      id: "service_scheduling",
      status: "warn",
      summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_SCHEDULING_RELOAD_NEEDED, {
        expected: DARWIN_SERVICE_PROCESS_TYPE,
        spawnType: query.spawnType,
      }),
      data: { processType, expectedProcessType: DARWIN_SERVICE_PROCESS_TYPE, spawnType: query.spawnType },
    }];
  }
  return [{
    id: "service_scheduling",
    status: "pass",
    summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_SCHEDULING_OK, { processType }),
    data: {
      processType,
      expectedProcessType: DARWIN_SERVICE_PROCESS_TYPE,
      ...(query.kind === "loaded" && query.spawnType !== null ? { spawnType: query.spawnType } : {}),
    },
  }];
}
