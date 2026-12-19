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
