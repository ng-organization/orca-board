import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

const HERDR_CORE_DIR_NAME = "herdr-core";
const SOCK_SUFFIX = ".sock";
const MAX_SCAN_DEPTH = 6;
const STOP_TIMEOUT_MS = 5_000;
const SKIP_DIR_NAMES = new Set(["node_modules", ".git"]);
const SAFE_SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export interface DiscoveredHerdrSocket {
  readonly session: string;
  readonly xdgRuntimeDir: string;
  readonly xdgStateHome: string | null;
  readonly socketPath: string;
}

export interface StopHerdrSessionsOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stopSession?: (target: DiscoveredHerdrSocket) => void;
  /** Injectable scanner (tests); defaults to {@link discoverHerdrCoreSockets}. */
  readonly discoverSockets?: (rootDir: string) => readonly DiscoveredHerdrSocket[];
}

function isMissingOrUnreadable(err: unknown): boolean {
  if (!(err instanceof Error) || !("code" in err)) return false;
  const code = err.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM";
}

function inferStateHome(runtimeDir: string, scanRoot: string): string | null {
  const rootPrefix = scanRoot.endsWith(sep) ? scanRoot : `${scanRoot}${sep}`;
  const xdgStateCandidate = join(dirname(runtimeDir), "xdg", "state");
  if (xdgStateCandidate.startsWith(rootPrefix) && existsSync(xdgStateCandidate)) {
    return xdgStateCandidate;
  }
  const siblingStateCandidate = join(runtimeDir, "state");
  if (siblingStateCandidate.startsWith(rootPrefix) && existsSync(siblingStateCandidate)) {
    return siblingStateCandidate;
  }
  return null;
}

function collectSocketsFromHerdrDir(
  herdrDir: string,
  scanRoot: string,
  seen: Set<string>,
  out: DiscoveredHerdrSocket[],
): void {
  let entries;
  try {
    entries = readdirSync(herdrDir, { withFileTypes: true });
  } catch (err: unknown) {
    if (isMissingOrUnreadable(err)) return;
    throw err;
  }
  const runtimeDir = dirname(herdrDir);
  const stateHome = inferStateHome(runtimeDir, scanRoot);
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.isDirectory()) continue;
    if (!entry.name.endsWith(SOCK_SUFFIX)) continue;
    const session = entry.name.slice(0, -SOCK_SUFFIX.length);
    if (session === "default" || !SAFE_SESSION_NAME_RE.test(session)) continue;
    const dedupeKey = `${runtimeDir}\0${session}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      session,
      xdgRuntimeDir: runtimeDir,
      xdgStateHome: stateHome,
      socketPath: join(herdrDir, entry.name),
    });
  }
}

function scanForHerdrDirs(
  currentDir: string,
  scanRoot: string,
  depth: number,
  seen: Set<string>,
  out: DiscoveredHerdrSocket[],
): void {
  if (depth > MAX_SCAN_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch (err: unknown) {
    if (isMissingOrUnreadable(err)) return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const fullPath = join(currentDir, entry.name);
    if (entry.name === HERDR_CORE_DIR_NAME && basename(currentDir) !== "state") {
      collectSocketsFromHerdrDir(fullPath, scanRoot, seen, out);
      continue;
    }
    scanForHerdrDirs(fullPath, scanRoot, depth + 1, seen, out);
  }
}

/**
 * Scans `rootDir` (without following symlinks) for isolated `herdr-core/<session>.sock`
 * files created during a test run, skipping `"default"` and unsafe session names.
 */
export function discoverHerdrCoreSockets(rootDir: string): readonly DiscoveredHerdrSocket[] {
  if (rootDir.length === 0 || !existsSync(rootDir)) return [];
  const seen = new Set<string>();
  const out: DiscoveredHerdrSocket[] = [];
  scanForHerdrDirs(rootDir, rootDir, 0, seen, out);
  return out;
}

export function buildIsolatedStopEnv(
  target: DiscoveredHerdrSocket,
  baseEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...baseEnv };
  Reflect.deleteProperty(next, "HC_SOCKET");
  Reflect.deleteProperty(next, "HC_TERMINAL_SOCKET");
  next["HC_SESSION"] = target.session;
  next["XDG_RUNTIME_DIR"] = target.xdgRuntimeDir;
  // Never leave XDG_STATE_HOME/HOME pointing at (or falling back to) the host's real ~/.local/state.
  next["XDG_STATE_HOME"] = target.xdgStateHome ?? join(target.xdgRuntimeDir, "state");
  next["HOME"] = target.xdgRuntimeDir;
  return next;
}

function defaultStopSession(
  target: DiscoveredHerdrSocket,
  baseEnv: Readonly<Record<string, string | undefined>>,
): void {
  const rawHcBin = baseEnv["ORCA_HC_BIN"]?.trim();
  const hcBin = rawHcBin !== undefined && rawHcBin.length > 0 ? rawHcBin : "hc";
  const stopEnv = buildIsolatedStopEnv(target, baseEnv);
  spawnSync(hcBin, ["server", "stop"], {
    env: stopEnv,
    stdio: "ignore",
    timeout: STOP_TIMEOUT_MS,
  });
}

type StopScanResult =
  | { readonly ok: true; readonly sockets: readonly DiscoveredHerdrSocket[] }
  | { readonly ok: false; readonly reason: string };

function scanForStop(rootDir: string, options: StopHerdrSessionsOptions | undefined): StopScanResult {
  try {
    return { ok: true, sockets: (options?.discoverSockets ?? discoverHerdrCoreSockets)(rootDir) };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Stops every isolated herdr-core session whose socket lives under `rootDir`.
 * Must be called *before* deleting `rootDir`, otherwise `hc server stop` can no
 * longer locate `<XDG_RUNTIME_DIR>/herdr-core/<session>.sock`.
 * Never throws (scan and per-session failures are reported on stderr), so it is
 * safe to invoke synchronously inside a `process.on("exit")` handler.
 */
export function stopHerdrCoreSessionsInRootSync(
  rootDir: string | null | undefined,
  options?: StopHerdrSessionsOptions,
): readonly DiscoveredHerdrSocket[] {
  if (typeof rootDir !== "string" || rootDir.length === 0) return [];
  const scan = scanForStop(rootDir, options);
  if (!scan.ok) {
    process.stderr.write(`[temp-cleanup] failed to scan ${rootDir} for herdr-core sessions: ${scan.reason}\n`);
    return [];
  }
  const sockets = scan.sockets;
  if (sockets.length === 0) return [];
  const baseEnv = options?.env ?? process.env;
  const stopFn = options?.stopSession ?? ((target) => { defaultStopSession(target, baseEnv); });
  for (const target of sockets) {
    try {
      stopFn(target);
    } catch (err: unknown) {
      if (!isMissingOrUnreadable(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[temp-cleanup] failed to stop herdr-core session ${target.session}: ${msg}\n`);
      }
    }
  }
  return sockets;
}
