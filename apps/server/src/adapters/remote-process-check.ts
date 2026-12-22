import type { MachineCode } from "@orca-board/contract";
import type { HerdrClientPort } from "./herdr-types.ts";
import type { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";

export interface LocalProcessStatus {
  readonly alive: boolean;
  readonly comm: string | null;
  readonly argv: readonly string[];
}

export interface ProcessNodeInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly startTimeTicks: number | null;
  readonly comm?: string | null;
}

/**
 * Parses Linux `/proc/<pid>/stat` safely even when `comm` inside parentheses
 * contains spaces or nested parentheses (uses lastIndexOf `)`).
 */
export function parseLinuxProcStatWithState(raw: string): {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
  readonly state: string;
  readonly startTimeTicks: number;
} | null {
  const openParen = raw.indexOf("(");
  const closeParen = raw.lastIndexOf(")");
  if (openParen < 0 || closeParen <= openParen) return null;
  const pid = Number.parseInt(raw.slice(0, openParen).trim(), 10);
  const comm = raw.slice(openParen + 1, closeParen);
  const rest = raw.slice(closeParen + 1).trim().split(/\s+/u);
  const state = rest[0] ?? "";
  const ppid = Number.parseInt(rest[1] ?? "", 10);
  const startTimeTicks = Number.parseInt(rest[19] ?? "", 10);
  if (
    state.length === 0 ||
    !Number.isSafeInteger(pid) ||
    !Number.isSafeInteger(ppid) ||
    !Number.isSafeInteger(startTimeTicks)
  ) {
    return null;
  }
  return { pid, ppid, comm, state, startTimeTicks };
}

export function parseLinuxProcStat(
  raw: string,
): { readonly pid: number; readonly ppid: number; readonly startTimeTicks: number; readonly comm: string } | null {
  const full = parseLinuxProcStatWithState(raw);
  if (full === null || full.state === "Z" || full.state === "X" || full.state === "x") {
    return null;
  }
  return { pid: full.pid, ppid: full.ppid, startTimeTicks: full.startTimeTicks, comm: full.comm };
}

export function buildProcessIndex(allProcesses: readonly ProcessNodeInfo[]): {
  readonly byPid: ReadonlyMap<number, ProcessNodeInfo>;
  readonly childrenByPpid: ReadonlyMap<number, readonly ProcessNodeInfo[]>;
} {
  const byPid = new Map<number, ProcessNodeInfo>();
  const childrenByPpid = new Map<number, ProcessNodeInfo[]>();
  for (const proc of allProcesses) {
    byPid.set(proc.pid, proc);
    const list = childrenByPpid.get(proc.ppid);
    if (list === undefined) childrenByPpid.set(proc.ppid, [proc]);
    else list.push(proc);
  }
  for (const children of childrenByPpid.values()) {
    children.sort((a, b) => a.pid - b.pid);
  }
  return { byPid, childrenByPpid };
}

export function bfsFromStartPid(
  startPid: number,
  byPid: ReadonlyMap<number, ProcessNodeInfo>,
  childrenByPpid: ReadonlyMap<number, readonly ProcessNodeInfo[]>,
  visited: Set<number>,
  ordered: ProcessNodeInfo[],
): void {
  const queue: number[] = [startPid];
  while (queue.length > 0) {
    const currentPid = queue.shift();
    if (currentPid === undefined || visited.has(currentPid)) continue;
    visited.add(currentPid);
    const node = byPid.get(currentPid);
    if (node !== undefined) ordered.push(node);
    const children = childrenByPpid.get(currentPid) ?? [];
    for (const child of children) {
      if (!visited.has(child.pid)) queue.push(child.pid);
    }
  }
}

export type RemoteProcessCheckResult =
  | { readonly kind: "ok"; readonly status: LocalProcessStatus }
  | { readonly kind: "unreachable" };

export type RemoteProcessInspector = (params: {
  readonly machineName: string;
  readonly machineCode: MachineCode;
  readonly pid: number;
}) => Promise<RemoteProcessCheckResult>;

/**
 * Pure POSIX `sh` script (no `python3` dependency) that inspects one PID on
 * Linux (`/proc/<pid>/stat` + `/proc/<pid>/cmdline`) or macOS/BSD (`ps`) and
 * returns `DEAD`, `ALIVE_NUL`, or `ALIVE_ARGS` with exact command + argv.
 */
export const REMOTE_PROCESS_CHECK_SH = `
pid="$1"
if [ -r "/proc/$pid/stat" ]; then
  raw=$(cat "/proc/$pid/stat" 2>/dev/null) || { printf 'DEAD\\n'; exit 0; }
  st=$(printf '%s' "$raw" | awk '{ i=length($0); while(i>0 && substr($0,i,1)!=")") i--; split(substr($0,i+1), a); print a[1] }')
  cm=$(printf '%s' "$raw" | awk '{ l=index($0,"("); i=length($0); while(i>0 && substr($0,i,1)!=")") i--; if(l>0 && i>l) print substr($0,l+1,i-l-1) }')
  case "$st" in Z*|X*|x*|"") printf 'DEAD\\n'; exit 0 ;; esac
  printf 'ALIVE_NUL\\n%s\\n' "$cm"
  if [ -r "/proc/$pid/cmdline" ]; then cat "/proc/$pid/cmdline" 2>/dev/null; fi
  exit 0
fi
if [ -d "/proc" ]; then
  printf 'DEAD\\n'
  exit 0
fi
sc=$(ps -o state=,comm= -p "$pid" 2>/dev/null) || { printf 'DEAD\\n'; exit 0; }
st=$(printf '%s\\n' "$sc" | awk 'NR==1{print $1}')
cm=$(printf '%s\\n' "$sc" | awk 'NR==1{$1=""; sub(/^ +/,""); print}')
case "$st" in Z*|X*|x*|"") printf 'DEAD\\n'; exit 0 ;; esac
printf 'ALIVE_ARGS\\n%s\\n' "$cm"
ps -o args= -p "$pid" 2>/dev/null || true
`.trim();

/**
 * Splits a POSIX `ps -o args=` line into argv tokens (respecting simple single
 * and double quotes so shell wrapper script paths and `-c "..."` flags remain
 * intact for `isInteractiveBareShell`).
 */
const POSIX_ARG_TOKEN_RE = /"([^"]*)"|'([^']*)'|(\S+)/gu;

function splitPosixArgsLine(raw: string): readonly string[] {
  const tokens: string[] = [];
  for (const match of raw.trim().matchAll(POSIX_ARG_TOKEN_RE)) {
    const val = match[1] ?? match[2] ?? match[3] ?? "";
    if (val.length > 0) tokens.push(val);
  }
  return tokens;
}

export function parsePosixPsOutput(
  stateCommOut: string,
  argsOut: string,
): LocalProcessStatus {
  const line = stateCommOut.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  if (line.length === 0) return { alive: false, comm: null, argv: [] };
  const spaceIdx = line.search(/\s/u);
  const state = spaceIdx >= 0 ? line.slice(0, spaceIdx) : line;
  const comm = spaceIdx >= 0 ? line.slice(spaceIdx).trim() : "";
  const commOrNull = comm.length > 0 ? comm : null;
  if (state.startsWith("Z") || state.startsWith("X") || state.startsWith("x")) {
    return { alive: false, comm: commOrNull, argv: [] };
  }
  const parsedArgs = splitPosixArgsLine(argsOut);
  const argv = parsedArgs.length > 0 ? parsedArgs : commOrNull !== null ? [commOrNull] : [];
  return { alive: true, comm: commOrNull, argv };
}

export function parseRemoteProcessCheckBuffer(raw: Buffer): RemoteProcessCheckResult {
  const firstNl = raw.indexOf(0x0a);
  const header = (firstNl >= 0 ? raw.subarray(0, firstNl) : raw).toString("utf8").trim();
  if (header === "DEAD") {
    return { kind: "ok", status: { alive: false, comm: null, argv: [] } };
  }
  if ((header !== "ALIVE_NUL" && header !== "ALIVE_ARGS") || firstNl < 0) {
    return { kind: "unreachable" };
  }
  const rest = raw.subarray(firstNl + 1);
  const secondNl = rest.indexOf(0x0a);
  const commRaw = (secondNl >= 0 ? rest.subarray(0, secondNl) : rest).toString("utf8").trim();
  const comm = commRaw.length > 0 ? commRaw : null;
  const payload = secondNl >= 0 ? rest.subarray(secondNl + 1) : Buffer.alloc(0);
  const argv =
    header === "ALIVE_NUL"
      ? payload.toString("utf8").split("\0").filter((p) => p.length > 0)
      : splitPosixArgsLine(payload.toString("utf8"));
  return {
    kind: "ok",
    status: { alive: true, comm, argv: argv.length > 0 ? argv : comm !== null ? [comm] : [] },
  };
}

export function parsePsPidPpidOutput(stdout: string): ProcessNodeInfo[] {
  const out: ProcessNodeInfo[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const parts = line.trim().split(/\s+/u);
    if (parts.length < 2) continue;
    const pid = Number.parseInt(parts[0] ?? "", 10);
    const ppid = Number.parseInt(parts[1] ?? "", 10);
    if (Number.isSafeInteger(pid) && Number.isSafeInteger(ppid)) {
      const comm = parts.length >= 3 ? parts.slice(2).join(" ") : undefined;
      out.push({ pid, ppid, startTimeTicks: null, ...(comm !== undefined ? { comm } : {}) });
    }
  }
  return out;
}

export function parsePsPidPpidStatCommOutput(stdout: string): ProcessNodeInfo[] {
  const out: ProcessNodeInfo[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split(/\s+/u);
    if (parts.length < 3) continue;
    const pid = Number.parseInt(parts[0] ?? "", 10);
    const ppid = Number.parseInt(parts[1] ?? "", 10);
    const state = parts[2] ?? "";
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
    if (state.startsWith("Z") || state.startsWith("X") || state.startsWith("x")) continue;
    const comm = parts.length >= 4 ? parts.slice(3).join(" ") : undefined;
    out.push({ pid, ppid, startTimeTicks: null, ...(comm !== undefined ? { comm } : {}) });
  }
  return out;
}

export function createRemoteProcessInspector(params: {
  readonly herdrClient: HerdrClientPort;
  readonly remoteQueue: PerMachineSerialQueue;
  readonly timeoutSeconds: number;
}): RemoteProcessInspector {
  return async ({ machineName, machineCode, pid }) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return { kind: "ok", status: { alive: false, comm: null, argv: [] } };
    }
    return params.remoteQueue.run(machineCode, async () => {
      try {
        const res = await params.herdrClient.execOnMachine({
          machineName,
          machineCode,
          argv: ["sh", "-c", REMOTE_PROCESS_CHECK_SH, "_", String(pid)],
          timeoutSeconds: params.timeoutSeconds,
        });
        if (res.timed_out || res.code !== 0) return { kind: "unreachable" };
        return parseRemoteProcessCheckBuffer(res.stdout);
      } catch (err: unknown) {
        return err instanceof Error ? { kind: "unreachable" } : { kind: "unreachable" };
      }
    });
  };
}
