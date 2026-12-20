import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  CLAUDE_CONFIG_DIR_BASENAME,
  CLAUDE_STATUSLINE_WRAPPER_BIN_NAME,
  CONFIG_FILE_NAME,
  DEFAULT_SERVER_PORT,
  GH_SHIM_BIN_NAME,
  GIT_SHIM_BIN_NAME,
  LAUNCHER_BIN_NAME,
  ORCA_HOME_ENV,
  ORCA_PORT_ENV,
  OWNER_CREDENTIAL_FILE_NAME,
  OWNER_QUOTE_EXCLUDE_FILE_NAME,
  PRIVATE_GITLEAKS_CONFIG_FILE_NAME,
  SHIMS_APP_DIR_NAME,
  resolveSystemHomeDir,
} from "./data-locations.ts";

export const ORCA_ISOLATED_RUN_ENV = "ORCA_ISOLATED_RUN";
export const DEFAULT_SERVICE_NAME = "orca-board";
export const DEFAULT_DARWIN_LABEL = "io.orca-board.server";

const APP_DIR_NAME = "orca-board";
const CLAUDE_SETTINGS_FILE_NAME = "settings.json";
const MAX_SYMLINK_HOPS = 32;
const SYSTEMD_UNIT_FILE_NAME = `${DEFAULT_SERVICE_NAME}.service`;
const DARWIN_PLIST_FILE_NAME = `${DEFAULT_DARWIN_LABEL}.plist`;
const CLIMBABLE_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);
const READLINK_FALLBACK_CODES = new Set(["EINVAL", "ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

export type OwnerCopyCollisionCode =
  | "OWNER_COPY_DIR_COLLISION"
  | "OWNER_COPY_FILE_COLLISION"
  | "OWNER_COPY_PORT_COLLISION"
  | "OWNER_COPY_SERVICE_NAME_COLLISION"
  | "OWNER_COPY_SERVICE_FILE_COLLISION";

export interface OwnerCopyCollision {
  readonly code: OwnerCopyCollisionCode;
  readonly message: string;
  readonly target: string;
}

export interface OwnerCopyCheckInput {
  readonly dirs?: readonly string[];
  readonly files?: readonly string[];
  readonly ports?: readonly number[];
  readonly serviceNames?: readonly string[];
  readonly serviceFiles?: readonly string[];
}

interface OwnerCopyLocations {
  readonly protectedDirs: readonly string[];
  readonly exactFiles: ReadonlySet<string>;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly shimsDir: string;
  readonly systemdUnitFile: string;
  readonly darwinPlistFile: string;
}

/**
 * Checks whether the current process is running in isolated mode.
 * Reads ONLY `process.env` — caller-supplied environment objects are ignored.
 */
export function isIsolatedRun(): boolean {
  const raw = process.env[ORCA_ISOLATED_RUN_ENV];
  return raw !== undefined && raw.trim().length > 0;
}

function getFsErrorCode(err: unknown): string | null {
  if (!(err instanceof Error) || !("code" in err)) return null;
  return typeof err.code === "string" ? err.code : null;
}

function stripTrailingSeparators(absPath: string): string {
  let trimmed = absPath;
  while (trimmed.length > 1 && trimmed.endsWith(sep)) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function joinMissingTail(base: string, missingTail: readonly string[]): string {
  if (missingTail.length === 0) return base;
  return stripTrailingSeparators(resolve(base, ...[...missingTail].reverse()));
}

function tryRealpath(absPath: string): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly climbable: boolean } {
  try {
    return { ok: true, path: stripTrailingSeparators(realpathSync(absPath)) };
  } catch (err: unknown) {
    const code = getFsErrorCode(err);
    return { ok: false, climbable: code !== null && CLIMBABLE_CODES.has(code) };
  }
}

function tryReadlinkRaw(absPath: string): string | null {
  try {
    return readlinkSync(absPath);
  } catch (err: unknown) {
    const code = getFsErrorCode(err);
    if (code !== null && READLINK_FALLBACK_CODES.has(code)) return null;
    throw err;
  }
}

interface SymlinkHopBudget {
  remaining: number;
}

function resolveNextSymlinkTarget(current: string, parent: string, budget: SymlinkHopBudget): string | null {
  if (budget.remaining <= 0) return null;
  const rawTarget = tryReadlinkRaw(current);
  if (rawTarget === null) return null;
  budget.remaining -= 1;
  const linked = stripTrailingSeparators(
    isAbsolute(rawTarget)
      ? resolve(rawTarget)
      : resolve(canonicalizePathWithBudget(parent, budget), rawTarget),
  );
  return linked !== current ? linked : null;
}

function canonicalizePathWithBudget(inputPath: string, budget: SymlinkHopBudget): string {
  const fallback = stripTrailingSeparators(resolve(inputPath));
  let current = fallback;
  const missingTail: string[] = [];

  for (;;) {
    const resolved = tryRealpath(current);
    if (resolved.ok) return joinMissingTail(resolved.path, missingTail);
    if (!resolved.climbable) return joinMissingTail(current, missingTail);

    const parent = stripTrailingSeparators(dirname(current));
    const linked = resolveNextSymlinkTarget(current, parent, budget);
    if (linked !== null) {
      current = linked;
      continue;
    }
    if (parent === current) return fallback;
    missingTail.push(basename(current));
    current = parent;
  }
}

export function canonicalizePath(inputPath: string): string {
  return canonicalizePathWithBudget(inputPath, { remaining: MAX_SYMLINK_HOPS });
}

function resolveOwnerCopyLocations(): OwnerCopyLocations {
  const sysHome = resolveSystemHomeDir();
  const configDir = canonicalizePath(join(sysHome, ".config", APP_DIR_NAME));
  const dataDir = canonicalizePath(join(sysHome, ".local", "share", APP_DIR_NAME));
  const stateDir = canonicalizePath(join(sysHome, ".local", "state", APP_DIR_NAME));
  const binDir = canonicalizePath(join(sysHome, ".local", "bin"));
  const shimsDir = canonicalizePath(join(sysHome, ".local", "share", SHIMS_APP_DIR_NAME));
  const exactFiles = new Set([
    canonicalizePath(join(configDir, CONFIG_FILE_NAME)),
    canonicalizePath(join(configDir, OWNER_CREDENTIAL_FILE_NAME)),
    canonicalizePath(join(configDir, PRIVATE_GITLEAKS_CONFIG_FILE_NAME)),
    canonicalizePath(join(configDir, OWNER_QUOTE_EXCLUDE_FILE_NAME)),
    canonicalizePath(join(sysHome, CLAUDE_CONFIG_DIR_BASENAME, CLAUDE_SETTINGS_FILE_NAME)),
    canonicalizePath(join(binDir, LAUNCHER_BIN_NAME)),
    canonicalizePath(join(binDir, GIT_SHIM_BIN_NAME)),
    canonicalizePath(join(binDir, GH_SHIM_BIN_NAME)),
    canonicalizePath(join(binDir, CLAUDE_STATUSLINE_WRAPPER_BIN_NAME)),
  ]);
  return {
    protectedDirs: [configDir, dataDir, stateDir, shimsDir],
    exactFiles,
    dataDir,
    stateDir,
    shimsDir,
    systemdUnitFile: canonicalizePath(join(sysHome, ".config", "systemd", "user", SYSTEMD_UNIT_FILE_NAME)),
    darwinPlistFile: canonicalizePath(join(sysHome, "Library", "LaunchAgents", DARWIN_PLIST_FILE_NAME)),
  };
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  if (candidate === ancestor) return true;
  return ancestor === sep ? candidate.startsWith(sep) : candidate.startsWith(`${ancestor}${sep}`);
}

export function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

function checkDirs(dirs: readonly string[], owner: OwnerCopyLocations): OwnerCopyCollision[] {
  const collisions: OwnerCopyCollision[] = [];
  for (const rawDir of dirs) {
    const canonical = canonicalizePath(rawDir);
    const matched =
      owner.protectedDirs.find((ownerDir) => pathsOverlap(canonical, ownerDir)) ??
      [...owner.exactFiles].find((ownerFile) => isSameOrInside(ownerFile, canonical));
    if (matched !== undefined) {
      const detail =
        canonical === matched
          ? `Directory "${canonical}" collides with the owner's copy`
          : `Directory "${canonical}" collides with the owner's copy (${matched})`;
      collisions.push({ code: "OWNER_COPY_DIR_COLLISION", message: detail, target: canonical });
    }
  }
  return collisions;
}

function checkFiles(files: readonly string[], owner: OwnerCopyLocations): OwnerCopyCollision[] {
  const collisions: OwnerCopyCollision[] = [];
  for (const rawFile of files) {
    const canonical = canonicalizePath(rawFile);
    const hitsFile =
      owner.exactFiles.has(canonical) ||
      isSameOrInside(canonical, owner.dataDir) ||
      isSameOrInside(canonical, owner.stateDir) ||
      isSameOrInside(canonical, owner.shimsDir);
    if (hitsFile) {
      collisions.push({
        code: "OWNER_COPY_FILE_COLLISION",
        message: `File "${canonical}" collides with the owner's copy`,
        target: canonical,
      });
    }
  }
  return collisions;
}

function checkPorts(ports: readonly number[]): OwnerCopyCollision[] {
  return ports
    .filter((port) => port === DEFAULT_SERVER_PORT)
    .map((port) => ({
      code: "OWNER_COPY_PORT_COLLISION",
      message: `Port ${String(port)} collides with the owner's copy default port`,
      target: String(port),
    }));
}

function isOwnerServiceName(rawName: string): boolean {
  const normalized = rawName.trim().toLowerCase();
  return (
    normalized === DEFAULT_SERVICE_NAME ||
    normalized === SYSTEMD_UNIT_FILE_NAME ||
    normalized === DEFAULT_DARWIN_LABEL ||
    normalized === DARWIN_PLIST_FILE_NAME
  );
}

function checkServiceNames(serviceNames: readonly string[]): OwnerCopyCollision[] {
  return serviceNames
    .filter((rawName) => isOwnerServiceName(rawName))
    .map((rawName) => ({
      code: "OWNER_COPY_SERVICE_NAME_COLLISION",
      message: `Service name "${rawName}" collides with the owner's copy`,
      target: rawName,
    }));
}

function checkServiceFiles(serviceFiles: readonly string[], owner: OwnerCopyLocations): OwnerCopyCollision[] {
  const collisions: OwnerCopyCollision[] = [];
  for (const rawFile of serviceFiles) {
    const canonical = canonicalizePath(rawFile);
    if (canonical === owner.systemdUnitFile || canonical === owner.darwinPlistFile) {
      collisions.push({
        code: "OWNER_COPY_SERVICE_FILE_COLLISION",
        message: `Service file "${canonical}" collides with the owner's copy`,
        target: canonical,
      });
    }
  }
  return collisions;
}

export function findOwnerCopyCollisions(input: OwnerCopyCheckInput): readonly OwnerCopyCollision[] {
  const owner = resolveOwnerCopyLocations();
  return [
    ...(input.dirs !== undefined ? checkDirs(input.dirs, owner) : []),
    ...(input.files !== undefined ? checkFiles(input.files, owner) : []),
    ...(input.ports !== undefined ? checkPorts(input.ports) : []),
    ...(input.serviceNames !== undefined ? checkServiceNames(input.serviceNames) : []),
    ...(input.serviceFiles !== undefined ? checkServiceFiles(input.serviceFiles, owner) : []),
  ];
}

export function extractPortFromUrl(rawUrl: string): number | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port.length > 0) {
      const port = Number.parseInt(parsed.port, 10);
      return Number.isInteger(port) ? port : null;
    }
    if (parsed.protocol === "https:") return 443;
    return parsed.protocol === "http:" ? 80 : null;
  } catch (err: unknown) {
    if (err instanceof TypeError) return null;
    throw err;
  }
}

export function formatOwnerCopyCollisionMessage(collisions: readonly OwnerCopyCollision[]): string {
  const details = collisions.map((item) => item.message).join("; ");
  const hasPort = collisions.some((item) => item.code === "OWNER_COPY_PORT_COLLISION");
  const hasNonPort = collisions.some((item) => item.code !== "OWNER_COPY_PORT_COLLISION");
  const hints: string[] = [];
  if (hasNonPort) hints.push(`set ${ORCA_HOME_ENV} to a temporary directory`);
  if (hasPort) hints.push(`use port 0 (e.g. --port 0 or ${ORCA_PORT_ENV}=0)`);
  hints.push('for real-machine verification run "pnpm run verify:real"');
  return `Refused in isolated run (${ORCA_ISOLATED_RUN_ENV}): ${details}. Fix: ${hints.join("; ")}.`;
}

export class OwnerCopyCollisionError extends Error {
  readonly collisions: readonly OwnerCopyCollision[];

  constructor(collisions: readonly OwnerCopyCollision[]) {
    super(formatOwnerCopyCollisionMessage(collisions));
    this.name = "OwnerCopyCollisionError";
    this.collisions = collisions;
  }
}

export function assertNotOwnerCopyInIsolatedRun(input: OwnerCopyCheckInput): void {
  if (!isIsolatedRun()) return;
  const collisions = findOwnerCopyCollisions(input);
  if (collisions.length > 0) throw new OwnerCopyCollisionError(collisions);
}
