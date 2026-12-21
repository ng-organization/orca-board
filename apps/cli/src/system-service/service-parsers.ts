import type { DiagnosticCheckItem } from "@orca-board/contract";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import { DARWIN_SERVICE_PROCESS_TYPE } from "./service-spec.ts";
import type { ServiceOpContext } from "./service-types.ts";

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

async function queryRunningDarwinSpawnType(ctx: ServiceOpContext, plistText: string): Promise<string | null> {
  const uid = ctx.adapter.getUid();
  if (uid === null) return null;
  const userDomain = `user/${String(uid)}`;
  const desktopDomain = "gui/uid".replace("uid", String(uid));
  const domains = parseLaunchdPlistSessionType(plistText) === "Background"
    ? [userDomain, desktopDomain]
    : [desktopDomain, userDomain];
  for (const domain of domains) {
    const res = await ctx.adapter.runCommand("launchctl", ["print", `${domain}/${ctx.spec.identity.darwinLabel}`], 3_000);
    if (res.exitCode === 0 && !res.timedOut && res.spawnErrorCode === null) {
      return parseLaunchctlSpawnType(res.stdout);
    }
  }
  return null;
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
    const currentLabel = processType ?? translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_SCHEDULING_UNSET);
    return [{
      id: "service_scheduling",
      status: "warn",
      summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_SCHEDULING_NOT_INTERACTIVE, {
        processType: currentLabel,
        expected: DARWIN_SERVICE_PROCESS_TYPE,
      }),
      data: { processType, expectedProcessType: DARWIN_SERVICE_PROCESS_TYPE },
    }];
  }
  const spawnType = await queryRunningDarwinSpawnType(ctx, plistText);
  if (spawnType !== null && !/^interactive\b/iu.test(spawnType)) {
    return [{
      id: "service_scheduling",
      status: "warn",
      summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_SCHEDULING_RELOAD_NEEDED, {
        expected: DARWIN_SERVICE_PROCESS_TYPE,
        spawnType,
      }),
      data: { processType, expectedProcessType: DARWIN_SERVICE_PROCESS_TYPE, spawnType },
    }];
  }
  return [{
    id: "service_scheduling",
    status: "pass",
    summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_SCHEDULING_OK, { processType }),
    data: {
      processType,
      expectedProcessType: DARWIN_SERVICE_PROCESS_TYPE,
      ...(spawnType !== null ? { spawnType } : {}),
    },
  }];
}
