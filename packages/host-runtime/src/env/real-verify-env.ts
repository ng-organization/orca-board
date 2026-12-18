import { join, resolve, sep } from "node:path";
import {
  ORCA_DATA_DIR_ENV,
  ORCA_HOME_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_STATE_DIR_ENV,
  XDG_STATE_HOME_ENV,
  readAbsoluteEnvPath,
} from "../paths/data-locations.ts";
import { ORCA_ISOLATED_RUN_ENV } from "../paths/owner-copy.ts";
import {
  REAL_VERIFY_HC_SESSION_PREFIX,
  deriveRealVerifyHcSession,
} from "../paths/service-identity.ts";
import { XDG_RUNTIME_DIR_ENV } from "./test-isolation-env.ts";

export const HC_SESSION_ENV = "HC_SESSION";
export const HC_SOCKET_ENV = "HC_SOCKET";
export const HC_TERMINAL_SOCKET_ENV = "HC_TERMINAL_SOCKET";
export const ORCA_HC_BIN_ENV = "ORCA_HC_BIN";
export const ORCA_TAILSCALE_BIN_ENV = "ORCA_TAILSCALE_BIN";
export const ORCA_BOARD_DIST_DIR_ENV = "ORCA_BOARD_DIST_DIR";
export const ORCA_NO_BROWSER_ENV = "ORCA_NO_BROWSER";
export const REAL_VERIFY_BOARD_DIST_SUBDIR = "board-dist";
export const REAL_VERIFY_HC_STATE_SUBDIR = "hc-state";
export const REAL_VERIFY_RUNTIME_DIR_ROOT = "/tmp";
export const REAL_VERIFY_RUNTIME_DIR_PREFIX = "ov-";
export const MAX_HERDR_SOCKET_PATH_BYTES = 103;

export interface ResolvedRealVerifyRuntimeDir {
  readonly dir: string;
  readonly owned: boolean;
}

const CLEARED_REAL_VERIFY_ENV_KEYS: ReadonlySet<string> = new Set([
  ORCA_DATA_DIR_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_LOG_DIR_ENV,
  HC_SOCKET_ENV,
  HC_TERMINAL_SOCKET_ENV,
]);

function readCurrentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/**
 * Derives a short per-instance XDG_RUNTIME_DIR under `/tmp` so herdr-core's
 * Unix domain socket path stays well within macOS's 103-byte sun_path limit
 * even when the caller has no XDG_RUNTIME_DIR set.
 */
export function deriveRealVerifyRuntimeDir(
  orcaHome: string,
  uid: number | null = readCurrentUid(),
): string {
  const session = deriveRealVerifyHcSession(orcaHome);
  const suffix = session.slice(REAL_VERIFY_HC_SESSION_PREFIX.length);
  const dirName =
    uid !== null
      ? `${REAL_VERIFY_RUNTIME_DIR_PREFIX}${String(uid)}-${suffix}`
      : `${REAL_VERIFY_RUNTIME_DIR_PREFIX}${suffix}`;
  return join(REAL_VERIFY_RUNTIME_DIR_ROOT, dirName);
}

function isOwnedRealVerifyRuntimeDirPath(dirPath: string): boolean {
  const normalized = resolve(dirPath);
  const roots = [REAL_VERIFY_RUNTIME_DIR_ROOT, `/private${REAL_VERIFY_RUNTIME_DIR_ROOT}`];
  return roots.some((root) =>
    normalized.startsWith(`${root}${sep}${REAL_VERIFY_RUNTIME_DIR_PREFIX}`),
  );
}

/**
 * Keeps an existing absolute XDG_RUNTIME_DIR (e.g. Linux `/run/user/<uid>` for
 * `systemctl --user`, or a test sandbox's runtime dir), and falls back to a
 * short owned per-instance directory under `/tmp` when unset or when inherited
 * from another verify:real instance's `/tmp/ov-*` directory.
 */
export function resolveRealVerifyRuntimeDir(
  orcaHome: string,
  env: Readonly<Record<string, string | undefined>> = {},
  uid: number | null = readCurrentUid(),
): ResolvedRealVerifyRuntimeDir {
  const existing = readAbsoluteEnvPath(env, XDG_RUNTIME_DIR_ENV);
  if (existing !== undefined && !isOwnedRealVerifyRuntimeDirPath(existing)) {
    return { dir: existing, owned: false };
  }
  return { dir: deriveRealVerifyRuntimeDir(orcaHome, uid), owned: true };
}

/**
 * Builds the subprocess environment for real-machine verification:
 * keeps the caller's real HOME, XDG_CONFIG_HOME (systemd looks up unit files there)
 * and any existing absolute XDG_RUNTIME_DIR (systemctl --user needs the user bus;
 * when unset, e.g. on macOS, assigns a short per-instance directory under `/tmp` so
 * herdr-core's socket path stays under macOS's 103-byte limit), pins ORCA_HOME to the
 * isolated verification directory, pins HC_SESSION to an instance-derived session and
 * XDG_STATE_HOME into the instance directory so herdr-core state is cleaned with the
 * instance, pins ORCA_BOARD_DIST_DIR to a board build inside the instance directory (so the
 * outer value never leaks in and `--clean` removes the build), sets ORCA_NO_BROWSER so
 * `orca open` never launches a desktop browser, strips external ORCA_DATA_DIR / ORCA_STATE_DIR / ORCA_LOG_DIR and
 * HC_SOCKET / HC_TERMINAL_SOCKET overrides, and always sets ORCA_ISOLATED_RUN itself
 * (never reading from process.env).
 */
export function buildRealVerifyEnv(
  orcaHome: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> {
  const trimmedHome = orcaHome.trim();
  if (trimmedHome.length === 0) {
    throw new Error(`${ORCA_HOME_ENV} must be a non-empty directory path`);
  }
  const resolvedHome = resolve(trimmedHome);
  const next: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!CLEARED_REAL_VERIFY_ENV_KEYS.has(key)) {
      next[key] = value;
    }
  }
  next[ORCA_HOME_ENV] = resolvedHome;
  next[ORCA_ISOLATED_RUN_ENV] = "1";
  next[HC_SESSION_ENV] = deriveRealVerifyHcSession(resolvedHome);
  next[XDG_STATE_HOME_ENV] = join(resolvedHome, REAL_VERIFY_HC_STATE_SUBDIR);
  next[XDG_RUNTIME_DIR_ENV] = resolveRealVerifyRuntimeDir(resolvedHome, env).dir;
  next[ORCA_BOARD_DIST_DIR_ENV] = join(resolvedHome, REAL_VERIFY_BOARD_DIST_SUBDIR);
  next[ORCA_NO_BROWSER_ENV] = "1";
  return next;
}
